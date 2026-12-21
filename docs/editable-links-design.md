# Links that let people edit or add files

Status: proposed 2026-12-22, for the owner. Nothing here is built. Read against main at `0e23a1387`. It builds on `docs/drive-design.md` ("A link is a share without a grantee"), `docs/integrity-design.md`, `docs/editing-design.md` and `docs/family-sharing-design.md`.

The weakest parts, first:

- **View and edit are not separated by keys.** Whoever opens a folder to edit it holds the same reading key as someone who may only view it. What separates them is a signing key and the server's check.
- **Everyone on an edit link is one writer.** Nobody, the owner included, can tell two visitors on the same link apart, and there is no proof of who they are.
- **A file sent to an "add files" link is not in the folder until a device of the person who made the link is opened.** That is the price of making "can't see what's here" true without trusting the server.

Edit links also can't ship yet: they need two pieces of work that are in progress (section 11). "Add files" needs neither and can go first.

## 1. Three kinds of link

| Kind              | What the visitor can do                                          | What the visitor sees                              |
| ----------------- | ---------------------------------------------------------------- | -------------------------------------------------- |
| **Can view**      | Browse, preview, download, keep a copy. Today's link, unchanged. | Everything in the item                             |
| **Can edit**      | All of that, and add files, make folders and change files        | Everything in the item                             |
| **Can add files** | Send files into a folder                                         | The link's title, and what they sent in this visit |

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
| Sealing to someone with no account     | The report's anonymous hybrid seal, suite 2 (`packages/crypto/src/drive/reports.ts`)                           |
| Publishing a finished upload elsewhere | Attach: an upload that lost a race is published as a new file under fresh keys, without another upload         |
| "Came through a link" signatures       | The saved statement forms, whose last field is `"link"`, and their neutral line in Info                        |
| Two people saving at once              | `expectedVersionId`, and Save on top / Save as a copy / Open theirs                                            |
| Vouching for a link in a family        | The share record, hybrid signed, with grantee `link:<id>`                                                      |
| Shutting someone out                   | Refuse at once, then the key change                                                                            |
| Undoing                                | Trash and the earlier version, 30 days                                                                         |
| A short-lived proof held by the client | The server-sealed cursor (`packages/db/src/share-cursor.ts`)                                                   |

New: the writing key, one signature domain for link-written records, the waiting list of sent files, and a rule about which versions a link's save may push out.

## 3. "Can add files"

### Making the link

The maker's device:

1. Makes a 32-byte seed, and from it a key pair of the current share suite (X25519 with ML-KEM; 1024 once that suite ships). It also makes a random 32-byte `blind`.
2. Computes the fragment's secret from them, instead of picking it at random:

    ```
    secret = SHA-256(encode(["hushos/drive/request/secret", 1, linkId, workspaceId, blind, sha256(publicKeys)]))
    ```

3. Seals `blind || publicKeys` under a key derived from `linkKey`, and the title under a second key derived from it.
4. Seals the seed under a key derived from its settings key, the way the rollback marks are, with `["hushos/drive/request-seed", 1, userId, workspaceId, nodeId, linkId]` as context.

The address keeps its length. A visitor's page opens the box, computes the secret again, and refuses if it isn't the one in the address. So **the address itself names the keys files are sealed to.** The server can't swap in its own, even with the help of someone who holds the link. And since the server never sees the public keys, it can't make up a file either.

The password works as today: it is part of `linkKey`, so the box doesn't open without it. Changing it seals the same box again; files already sent still open.

### Sending a file

The visitor's device makes a random drop key and seals it to the public keys: the report's construction under its own label, `hushos/drive/request-drop/v1`, with the workspace, link, drop and object ids bound in. Under the drop key go the file's name, type, dates, content key and thumbnail details. The bytes are uploaded as any file's are, in the same content suite, padding included.

No signature by the visitor is stored. It would prove nothing the seal doesn't: that the sender had the link.

### Taking files in

A completed upload doesn't publish. It moves to a new state, `received`: it counts towards the owner's space, never expires on its own, and is listed only to the maker.

When one of the maker's devices is unlocked with HushOS open, it takes each file in:

1. Opens the drop, and checks the name with the ordinary name rules, the size and the format. Unknown attributes are dropped: a visitor doesn't get to set a colour or a tag.
2. Makes a **fresh node key**, wraps the content key under it, and publishes through attach, as a new file in the folder. The sender keeps only the content key of the bytes they sent, which tells them nothing new. They can't rename the file or follow what happens to it.
3. Signs both records with the existing saved form, so shipped apps already read it (they say it was saved from a link). Info in new ones says it came through a link. Neither says the maker wrote it.

A drop that doesn't open, or whose name breaks the rules, is kept aside: "1 file couldn't be added", with Delete. It never enters the folder, so it can't hold up a key change. Names that clash get the ordinary number.

Taking in is idempotent: two devices at once publish one file (the drop's row is locked, and the second finds it gone).

If the folder is in the Trash, the link opens for nobody and what waits stays waiting. Deleting the folder forever deletes what waits too, and the confirm counts it.

**What this costs.** Other people in the folder see the file only once the maker's device has been opened. The maker sees "3 files are being added" as soon as it is. A notice tells them files have arrived (section 10). Sealing the seed to the family as well would let any member's device take files in; that would need re-sealing at every change of the family's keys, and is left for later.

**Key changes don't touch it.** Nothing the visitor holds opens the folder, so stopping the link needs no key change: the server refuses, the device takes in what waits, and the seed is deleted.

**What the sender sees.** The title, "Add files", and progress for what they sent in this visit. After a reload, nothing. They can't withdraw a file: the server couldn't tell its sender from anyone else with the link.

## 4. "Can edit": the writing key

### Why the token isn't enough

Today the token alone gets the ciphertext, and the server can't check the password: the visitor's device just fails to open the box. For reading, that is fine. For writing it isn't. The token is in the path, so it goes wherever a path goes: a proxy's log, a link scanner, a chat app fetching a preview. If it allowed writes, a leaked path would be enough to fill someone's space with rubbish.

So a write needs a key that only the whole address, and the password if there is one, can give:

```
writingSeed = HKDF-SHA256(linkKey, info = ["hushos/drive/link-write/v1", linkId, workspaceId, generation])
```

From the seed comes an Ed25519 and ML-DSA pair. The server stores the public half. A new **generation** starts when the link is made, when its password changes and when it is turned from view to edit. Earlier generations' public keys are kept, marked ended, so old records can still be named.

"Can add files" uses the same writing key to prove the visitor may send, under its own label. There it signs nothing that is stored.

### Who vouches for it

The server can't be the one to say which key belongs to the link, or it would name its own.

- **My files.** The maker's device signs, hybrid: `["hushos/drive/link-writer", 1, workspaceId, nodeId, keyEpoch, linkId, generation, keysDigest, granterUserId, granterKeyVersion]`. People the folder is shared with check it against the maker they already trust. The owner's own devices go by their sealed sharing ledger, which records the link's role and generation.
- **Family folders.** The share record that exists, with role `editor` and the digest of the writing keys as `granteeKeyDigest`. Shipped clients and the server refuse exactly that today (`family-shares.ts` requires role `viewer` and an empty digest for a link), and an old client could end a link it refuses. So every client reads it one release before any writes it.

`keyEpoch` is there so a stopped link's statement can't be replayed: after the key change it names an old epoch. That helps a reader who can see the linked folder. Someone who was only given a folder inside it can't tell, and has the server's word. The family record has no epoch, so there too it is the server's word until the family's sealed list of shares says the link ended.

### Who signed a change

A link's records are signed over their own domains, `hushos/drive/sig/metadata-link` and `…/version-link`, which name the link and generation beside today's fields. The signer column stays empty and `writer_link` is set. A different domain means **a link's signature never verifies as a person's**, whatever the server says about the row.

A new verdict, `by-link`:

| Where                         | What is shown                                                                         |
| ----------------------------- | ------------------------------------------------------------------------------------- |
| The row                       | A small neutral "By link"                                                             |
| Info, version list            | "Changed by someone with the link" or "Added by someone with the link", with the date |
| Anything that fails the check | "Unverified", as today                                                                |

- Being signed in changes nothing. The link's requests carry no session, on purpose, and a claimed name would be exactly the passing-off this must prevent. To have names, share with the person's account.
- No "type your name" box. It would be read as proof.
- The owner holds the secret too, so could write as "someone with the link". The verdict says no more than that it came through the link. It isn't evidence against anybody, and no wording may suggest it is.

### With the coming file signatures

The new version statement will be hybrid and cover the stored bytes. It must be able to name a writer that is a link: `["link", linkId, generation]` where a person's id and key version go. This design asks for that field now, before the format is fixed. Edit links wait for that statement, so only one format of link signature is ever stored. Taken-in files are the maker's records and follow whatever the maker's device signs, still in the saved form.

### In a key change

The device that walks the folder checks each link-signed record while the writing key still counts:

- It holds: the device signs it again with the saved form. It vouches for "came through a link" and no more.
- It doesn't: `resealed`, so Unverified, as now.

After the walk no raw link signature of an ended generation should be left, so one that turns up later is Unverified. In a family folder a rotation may never write the saved form today, so that a manager can't launder someone's record; the exception is a record whose link signature the device itself just checked against a share record it accepts. A shipped client that doesn't know links yet re-seals them as Unverified, which is honest and loses the marker. That is the other reason to read first.

## 5. What the server checks on every write

A visitor first proves the writing key: the server gives a challenge, the page signs it with the link's id and a random **visit id**, and the server returns a sealed ticket good for 30 minutes. The ticket holds link, generation and visit. Then, on begin, complete, attach, new folder, trash and rename alike, inside the transaction:

1. The token's hash finds a link that isn't turned off or past its end date, by the server's clock.
2. The link's kind allows this action, now, not when the ticket was made.
3. The ticket is this link's and names its latest generation.
4. The item is inside the link's item: walk up to it, as reads do. Not in the Trash. The link's own item can't be renamed, moved or trashed.
5. In a family: the family still allows it, and the maker is still a member.
6. The link's allowance, item count and open uploads; then the owner's or family's space.
7. The folder isn't being given new keys (409 `rotating`), the epoch is current, the version is the one the edit started from.
8. The record's signature holds under the stored public key, over a statement naming this link. The visitor can't choose the signer: a record that names a person is refused.
9. An upload belongs to its visit. Another visitor can't add parts to it, finish it or cancel it.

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

| Change                 | At once                                            | Keys                                                                                                                                            |
| ---------------------- | -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| View to edit           | New generation, signed by the maker. Same address. | None. The confirm says that everyone who has the link can now edit.                                                                             |
| Edit to view           | Every write refused, open uploads released         | Key change. The link is carried over as a view link.                                                                                            |
| Edit, turned off       | Refused for reading and writing                    | Key change, as today                                                                                                                            |
| Edit, password changed | New generation. The old password writes nothing.   | None, as today. Someone who already opened it keeps the reading key.                                                                            |
| Add files, turned off  | Refused                                            | None. What waits is taken in, then the seed is deleted.                                                                                         |
| End date passes        | Refused                                            | None today, and none for view or add files. New for edit: the maker's device turns the link off when it next opens, and the key change follows. |

Changing from edit to view needs the key change only so that old link signatures stop counting. It is also slow for a large folder, and the person waits for nothing: the refusal is immediate.

A stopped link stays stopped. There is no "turn on again", because the address may have been the problem.

One hole to close with it: `secretEnvelope` keeps the link's secret sealed under the item's own key, so the owner can show the address again. The server gives it only to members, but a server working with anyone who can view the item could open it, and for an edit link that yields the writing key. In My files, an edit link's copy is sealed under a key from the maker's settings key instead. In a family another member's device has to re-seal it in a key change, so it stays under the item's key there, and the threat list says so. An "add files" link's copy is always under the maker's own key: no key change ever touches it, so only the maker can copy its address again.

## 7. Space, limits and abuse

**Whose space.** The owner's, or the family's pool. A visitor has none. Uploads reserve it as any upload does.

**Limits, each per link:**

| Limit                     | Value                                                                                                                             |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Space for what it brought | The maker picks; 5 GB to start with (1 GB on Free). Counts what is stored now, Trash, waiting files and earlier versions included |
| Items it brought          | 1,000                                                                                                                             |
| Open uploads              | 20 per link, 5 per visit                                                                                                          |
| Uploads started, saves    | 60 an hour per visit, 600 per link                                                                                                |
| End date                  | Required. 30 days to start with, a year at most                                                                                   |

- Limits are checked per address first, then per visit, then per link. Today one visitor can use up a link's shared 120 requests a minute for everyone else; writes must not copy that.
- A visitor is told "There’s no more room here", with no figures. How full someone's drive is isn't theirs to know.
- View links keep "Never" as an end date. A forgotten link that shows something is a smaller harm than one that lets strangers put things in your drive.

**Counts, not logs.** The maker sees when the link was last used, how many times it was opened, and what was added through it. No visitor addresses and no list of visits: we say we don't log them, and an access log would end that. An "opens" limit isn't offered either. A page reload and a link scanner both count as an open, so it fails the person it was meant for.

**Malware.** The server can't scan what it can't read. What we do instead:

- Nothing someone added through a link opens or runs by itself. Previews use the existing sandboxed viewers.
- Downloading a file that came through a link and that a computer could run (programs, scripts, installers, disk images, documents with macros) asks first: "Someone with the link added this. Only open it if you expected it." Once per file.
- "Can add files" can't be used to pass files around: nobody who sends can fetch.
- "Can edit" can. It is a public drop box with someone else's name on the account. The end date, the allowance and reports are what limit that.

**Reports.** Visitors can report as today. Three changes:

- A report names the account that owns the space as the uploader, and that account can be suspended. For something added through a link that may be the victim. The operator must see "Added through a link, by someone without an account", from the row's `writer_link`, and the review page must not offer suspension first.
- The owner can report something added through their link. Today they are told "You cannot report your own files." The evidence is theirs to seal: they hold the keys.
- The page of an "add files" link can be reported for what it asks. Its title is sealed under its own key for this, so the report can include the title and nothing else.

A page that says "Add files" under our name is useful to a phisher ("Upload your passport"). It always says, in the same place, that HushOS isn't the one asking.

## 8. Undoing damage

**A link can't destroy anything.** That needs a new rule, because a file keeps one earlier version today: two saves through a link would push out the owner's text for good.

> A version a person wrote is never pushed out by a link's save, or by any save while the version that replaced it came from a link. It stays 30 days, then goes as today.

Beside those, one earlier version from a link is kept. So a file can hold a few versions more than now, never without end. "One earlier version" in the version lists and on the site changes accordingly.

A visitor can't delete forever, empty the Trash, or restore over something.

**Turn off and undo.** Two choices when an edit link is turned off: "Turn off" and "Turn off and undo". The second:

1. Turns the link off first, so nothing races it.
2. Moves files and folders the link added to the Trash.
3. Puts files it changed back to the last version a person wrote.
4. Then the key change runs.

It works from the server's `created_link` and `writer_link` columns, needs no keys for step 2 and 3, runs in batches of 200 and resumes if interrupted. It leaves alone, and counts for the person, anything a person has since changed, moved, or put something of their own into: "12 things undone. 2 were changed since by someone else and are still there." It is offered for 30 days after the link was turned off, on the link's row. The Trash is the way back from it.

The server decides which rows a link wrote. A dishonest one could leave some out or add some; the person sees the result in the folder and the Trash, and nothing is gone for 30 days.

For "Can add files" the same choice moves what was taken in to the Trash and deletes what waits.

## 9. What an editor may do

**First release:**

- Add files, photos from the phone included. Make a folder.
- Edit text, Markdown and tables in the browser, with the editors that exist.
- Rename, and move to the Trash, what this link itself added. Someone who picked the wrong file has to be able to take it back. This is the link's items, not the visitor's: the server can't tell visitors apart, so anyone with the link can remove what another added.

**Next:** cropping and marking images. The rules are the same; what has to be checked is the image library's weight on a phone browser. Then "replace with a file from this device", which is a save with a different source.

**Not:** renaming, moving or trashing what people put there; restoring; deleting forever; sharing; making links; tags and colours; editing live together (`docs/editing-together-design.md` leaves links out, and this doesn't change it).

Editing someone's file is allowed and renaming it isn't, for one reason: the first has a way back that the owner will notice, the version list, and a rename or a move has none.

**Two people at once.** The existing check: a save names the version it started from, and if that is no longer the current one the visitor chooses Save on top, Save as a copy or Open theirs. Several saves in one visit amend one version, as in the app. A save on top never pushes out a person's version (section 8).

**Nothing is left on a visitor's device.** Drafts are sealed with an account's key, and a visitor has none. So there are no drafts, and leaving with unsaved text warns first. On a phone that costs something: a browser that drops the tab loses the text. The page saves often for that reason: 30 seconds after typing stops and whenever the page is hidden, within one version.

## 10. The screens

### The phone browser first

Most people open these on a phone, once, without an account.

**Add files:** the title, one button, the list of what was sent.

- Title: what the maker wrote, or "Add files".
- "Only the people in this folder can open what you send." Not "only the person who asked": once added, everyone the folder is shared with can.
- "HushOS isn’t the one asking. Only send files to someone you know."
- One blue button, **Add files**. The phone's own picker offers the camera, photos and files. Several at once, each with its progress, retry and cancel.
- After: "Sent", with a tick per file. Closing the page during an upload warns; the screen is kept awake where the browser allows.
- Photos keep their location unless the sender removes it. Before sending photos: a "Leave out location" switch, on, using the existing photo tools where they handle the format, and saying so where they don't.

**Edit:** today's link page with an **Add** button (Add files, New folder) and **Edit** in the viewer for the kinds that have an editor. One line under the title: "Anyone with the link can change these files."

Password, ended and full: "Enter the password", "This link has ended", "There’s no more room here".

### Making and managing, the same in all apps

The share sheet's link section starts with one choice: **Can view**, **Can edit**, **Can add files**. "Can view" is chosen. Under the choice, one line for the chosen kind:

- Can edit: "Anyone with the link can change these files."
- Can add files: "Anyone with the link can add files. They can’t see what’s here."

Then the end date, the password and, for the two that write, the space they may use. For "Can add files", a title.

A link's row: its kind, its end date, when it was last used, how much was added. Its menu: Copy link, Change, Turn off. Changing view to edit asks: "Everyone who has this link will be able to change these files." Turning off an edit link offers "Turn off" and "Turn off and undo".

Before a file is taken in, the folder shows "3 files are being added" while it happens. The maker gets one notice per link, at most once an hour: "New files were added through a link." It can't say which folder, since the server doesn't know the name; the app shows it once open. It is one more kind of notification, under the setting that covers shares.

The iPhone, Android and Mac apps make, change, stop and undo links, take files in, and show "By link". All arrive with the web's (one PR per step covers every client).

**Links open in the phone apps.** `/s/` opens HushOS where it is installed. So the apps need both visitor screens as well, or the person with the app gets less than the person without. In the first release an app may show the edit link's folder and hand "Edit" to the browser; adding files must work in the app. A shipped app that meets a new kind of link must say to update or open it in a browser. What it says today to an unknown kind has to be checked before the server ever returns one, and the server refuses the new kinds to a client that doesn't declare it knows them.

## 11. Families and children

- **Who may.** The family's setting for sharing outside (Off, Managers, Everyone) covers all three kinds. It isn't split per kind: "may share with strangers" is the question it asks. When it is switched off or narrowed, links end as they do today.
- **Where.** An edit link can't be on a family folder's top, only on something inside it: the top changes keys only when the family's keys are replaced, which is too much to need for turning off a link. "Can add files" can be on the top, since it never needs a key change.
- **Who sees it.** Every member sees the links on the item, their kind and who made them. Managers can end any.
- **When the maker leaves or is removed.** Today a view link outlives its maker. A writing link ends in the same transaction as the membership: the maker knows the address, and would otherwise keep a way to write into the family after being removed. Files sent to their "add files" link and not yet taken in can't be opened by anyone else, and are deleted. Leaving asks to take them in first; being removed doesn't wait.
- **Whose space.** The family's. The link's allowance is what keeps one link from filling it for everyone.
- **Children.** Child accounts are designed and not built (`docs/groups-design.md` 3.6). Their default, no public links until a guardian allows it, covers all three kinds. One addition: in a family with a child, only managers may make a link that writes, whatever the setting, because what strangers add appears in front of the child. The server enforces both.

## 12. What each hostile party can do

**Someone with the link** (anyone it reached, by forwarding or a shared screen)

| Can                                                     | Stopped or limited by                                                                                        |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Read everything (view, edit)                            | Nothing. It is what the link is for.                                                                         |
| Change every file to rubbish                            | People's versions are kept 30 days; Turn off and undo                                                        |
| Overwrite twice to push out the original                | The version rule (section 8). Without it this is data loss.                                                  |
| Fill the space                                          | The allowance. Filling the allowance blocks others until the owner acts.                                     |
| Add items that open for nobody, so key changes stall    | The carry and freeze work (#679). Without it a stranger could block the very key change that shuts them out. |
| Send names made to confuse, or a file posing as a photo | The name rules; type from content; the question before a file that can run                                   |
| Remove what other visitors added                        | It goes to the Trash. Accepted.                                                                              |
| Pretend to be the owner or a member                     | Refused by the server; and the signature domain, for every client that checks                                |
| Stay in after the link is turned off                    | Refused at once; what they already downloaded is theirs                                                      |
| See what is in an "add files" folder                    | They have no key for it                                                                                      |

**The owner or maker** (the visitor trusts them, perhaps wrongly)

- Reads everything a visitor sends or writes, names and photo locations included. The page says who can open it.
- Can write as "someone with the link", and so invent a visitor's edit. It names no one.
- Can ask for things under a false title. The standing line, and reports.
- Can turn an edit link to view, or change files after someone downloaded them. As with any share.

**The server, or someone who took it over**

- Can't read, can't sign as the link, can't put a file into an "add files" folder, can't point the sender at other keys.
- Can hold back, delay or lose files and changes, show old versions (until a device that saw the newer one notices, as in `docs/integrity-design.md`), ignore an end date or an allowance, and say who wrote what wrongly. What it says wrongly about a writer fails the signature check and shows Unverified.
- Can let a stopped link write until the key change is done. The owner's devices show those as Unverified, because their own ledger says the link ended. Others with access may see "By link" until then, and in the cases in section 4 for longer.
- Together with someone who holds the link: everything that person can do, without limits, for as long as the keys last.
- Together with someone who can only view a family item: could open the stored secret of an edit link on it (section 6).
- Learns more than now: how many files were sent, their padded sizes and when; that an account asks for files; that a change came through a link. The title and the files' names stay sealed.
- **Serves the page.** A visitor in a browser runs whatever code it is given, every time, and has nothing pinned. For one that never installs an app this is the largest trust there is, for a link that writes as for one that shows. The security page says this of the web app, and must say it here.

## 13. The security page and the other promises

To change in the PR that ships each kind, not before:

| Where                       | Today                                                                                                  | Becomes                                                                                      |
| --------------------------- | ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| Links, first paragraph      | "Anyone with the link opens it in their own browser, without an account."                              | Adds the three kinds, and that anyone with an edit link can change the files                 |
| Links, exact terms, Visitor | "Browses, previews and downloads"                                                                      | What each kind can do. Edit is held back by the server and a signing key, not a reading key. |
| Links, exact terms          | Nothing                                                                                                | "Add files": sealed to keys the address names; opens on the maker's device                   |
| Signatures                  | "Every name and every version is also signed by the account that wrote it."                            | Or by the link it came through, which says nothing of who                                    |
| Signatures                  | "A key that only opens a folder, such as a link’s, can no longer plant a file or rename one unnoticed" | Stays true of a view link; an edit link can add and change, marked                           |
| Stopping                    | One account of turning off a link                                                                      | That "add files" needs no key change, and edit to view does one                              |
| What the server sees        | "which account wrote each change", "that a link exists"                                                | Adds: that a change came through a link, a link's kind and its counts                        |
| Versions, on every page     | One earlier version                                                                                    | The rule in section 8                                                                        |
| Reports                     | Who can report                                                                                         | Adds the owner, for what came through a link                                                 |

The same words stand in the terms, the privacy policy, `llms.txt`, the comparison page, the roadmap, `docs/drive-design.md` ("Links are viewer-only") and `docs/editing-design.md` ("never link visitors"). The terms need one new sentence: what comes in through your link is in your space, and yours to remove.

**Wrong today, whatever is decided here.** The page says of a link's password "we can’t tell whether there is one". The server stores `has_password` and tells every visitor, so the page can ask for it. Fix the sentence now: "we can tell that there is one, not what it is".

## 14. Tests that must exist

Each fails on something a person, an operator or an attacker would notice.

- **Crypto twins**, fixtures shared by TypeScript and Rust: a swapped public key, blind or link id in the "add files" box is refused; a drop moved to another link, workspace or object doesn't open; a wrong password gives another writing key; an earlier generation doesn't verify; a link's signature never verifies as an ordinary, saved or resealed statement, nor the reverse.
- **Server**: each check in section 5 refused by itself, at begin and at completion; turned off, expired or made view between the two; the token without the writing key; one visit touching another's upload; the last bytes of an allowance taken by two uploads at once; the space given back after abort, undo and purge; every user-only function refusing a link.
- **Versions**: link saves ten times over a person's file and the person's version is there; then a person saves, and it is still there; the 31st day.
- **Undo**: a file since edited, moved or trashed by a person; a folder a person put something in; interrupted half-way; run twice.
- **Taking in**: two devices at once; killed after publishing and before the drop is closed; a drop that doesn't open; a folder in the Trash; a key change running.
- **Families**: maker removed during an upload; sharing narrowed; an old client meeting an `editor` link record; a link on a folder's top refused.
- **Browser specs**: both visitor pages at phone size in WebKit, with a password, ended, and full; two visitors saving one file.

## 15. Order of PRs

First, two things already in progress that this depends on: the carry and freeze work (#679), on every client, and the hybrid file signature over the stored bytes, with room for a link as writer. **Edit links don't ship before both.** "Add files" depends on neither: a visitor plants nothing in the folder.

1. **Now, by itself:** the sentence about the link password on the security page.
2. **Add files, keys:** the box, the secret, the seed, the drop and the writing proof, in TypeScript and Rust, with fixtures.
3. **Add files, server:** the link's kind, tickets, waiting files, allowance and limits, the report changes. Not reachable from any client. The check that shipped apps meet a new kind politely belongs here.
4. **Add files, every client:** the visitor's page and app screen, making and managing, taking in, the notice, undo. Security page, terms and roadmap with it.
5. **Reading what a link wrote, every client:** link signatures, `by-link`, generations, the family record, the walker's re-signing, more than one earlier version. One release ahead of 7.
6. **Edit, server:** the writer type, the checks of section 5, the version rule, undo. Not reachable from any client.
7. **Edit, every client:** the visitor's page, changing a link, Turn off and undo, the question before files that can run. Security page and roadmap with it.
8. **After:** images, replacing with a file, any family member's device taking files in.

Steps 2 to 4 are useful alone. Any comparison with other services in the release's copy is checked on their own pages first.

## 16. Decisions for the owner

1. **Ship "Can add files" first, and "Can edit" after the two pieces it needs?** Recommended: yes. The first is safer, useful by itself, and blocked by nothing.
2. **The names "Can view", "Can edit", "Can add files"?** Recommended: yes, the same in every app.
3. **Files sent through "Can add files" appear when a device of the person who made the link is next opened. Accept?** Recommended: yes. Otherwise the promise that senders can't see the folder rests on our word, or the server needs a key.
4. **Changes show "Someone with the link", with no names, not even for people signed in?** Recommended: yes. A name we can't prove is worse than none. Who wants names shares with accounts.
5. **What an editor can do at first: add, make folders, edit text and tables, and rename or trash only what came through the link?** Recommended: yes. Images next. No renaming, moving or trashing other people's things.
6. **Links that write always end: 30 days unless changed, a year at most?** Recommended: yes. View links keep "Never".
7. **Space per link: 5 GB unless changed, 1 GB on Free, out of the owner's space?** Recommended: yes.
8. **Keep every version a person wrote for 30 days when a link's save replaces it?** Recommended: yes, and it isn't optional: without it two saves by a stranger destroy a file. It uses a little more space.
9. **"Turn off and undo" beside "Turn off"?** Recommended: yes, leaving alone what someone has changed since, and saying how many.
10. **No access log, no visitor addresses and no limit on opens, though others offer them?** Recommended: yes. Show counts and the last use. We say we don't log addresses, and that is worth more.
11. **In a family, end a member's writing links when they leave or are removed?** Recommended: yes, unlike view links. Files not yet added are lost, and leaving says so first.
12. **In a family with a child account, only managers make links that write?** Recommended: yes, when child accounts are built.
13. **Turning an edit link back to view changes the folder's keys, as turning it off does?** Recommended: yes. The person sees it take effect at once; the rest happens in the background.
14. **Ask before downloading a file that came through a link and can run on a computer?** Recommended: yes, once per file, and nothing for ordinary files.
15. **Let owners report what someone added through their link?** Recommended: yes, and show the operator that no account of ours sent it.
