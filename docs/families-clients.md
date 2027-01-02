# Families: rules every native client keeps

What the iPhone, the Mac and Android all do in a family, whatever the code is called. Each client's own document names its functions, files and screens, and says where it differs:

- [Android](../apps/android/docs/families.md)
- [iOS and the Mac](../apps/ios/docs/families.md)
- [hushos-core](../crates/hushos-core/docs/families.md), which signs, seals, opens and judges everything below

A change to a rule here changes it on every client, in the same pull request. The plan is `docs/groups-mobile-plan.md`; the design is `docs/groups-design.md`, `docs/optional-verification.md` and `docs/family-sharing-design.md`. Routes are numbered as there.

## Answers from the server

- No answer is: no connection, a timeout, 408, 429 and any 5xx but 501. It says nothing about the family. Nothing is wiped, deleted or let go of on it, and what was open stays open.
    - A page of something in front of the server (a proxy, a hotel's sign-in) is no answer either: a 200 that isn't JSON, or a refusal without HushOS's own code and words. One of the two alone isn't HushOS's. The sign-in's routes, where the account's settings and keys are read, refuse with words and not always a code.
    - JSON that isn't what was asked for is an answer, except from the sign-in's routes: there it is none, and never taken for the account having none.
    - Both phones hold one table of replies, row for row (`DriveAnswersTests`, `DriveAnswersTest`): a change to it goes into both.
    - One function on each client decides it, by the kind of failure and never by the words shown: `noAnswer` on the web, `FamilySync.transient` on the phones.
- Anything else the server says is its answer, one the client doesn't know included: a refusal, a list that can't be read, a 501, a 426. It closes the family's page, folders and open files at once, and deletes nothing: unsaved work and kept copies stay sealed until the family is accepted again. A 426 says to update HushOS.
- The families' list (route 2) goes by the same rule on the phones. Refused, it closes every family open there, in the refusal's words; the phone goes on asking, and the next list has each family checked, which opens it again. Until one comes, a check of a family alone doesn't: every Try again there, an open editor's too, asks for the list. A 404 without a code means that the server has no families only where the session never heard of one.
- Only a 404 `not-member` wipes a family.
- A 401 is the lost session, wherever it comes.
- Every group request carries `HushOS-Group-Write: 5`: from 5 on, a client says "I'm here" (below). The number and that call go together. The server refuses an admission whose signed invitation gives roles from an older client with 426 `unsupported`, said as "Update HushOS to do this." and never sent again.
- A phone never buys a family place. The server decides that from `HushOS-Client`, which every resend carries.

## The family guard

`docs/optional-verification.md` 2.8.

- One store per account, beside the contact guard: the same lock, sealed with `contact_guard_seal` kind `families` under the settings key, its envelope beside it.
- Merged with the core's `merge_pin` and never lowered.
- A store that doesn't read is unreadable, never absent.
- The guard an acceptance hands back is stored before the device record.
- The write barrier goes up before the core commits an acceptance (`accept_served`, `accept_joining`) and comes down only once the guard is stored. While it is up, every family write and send is refused; reading goes on.
- A write that meets a check still running waits for it, up to 10 seconds, and is judged afresh. One whose check failed to store its guard is refused at once with the storage words; one still waiting after that is refused as late ("This family is still being checked. Try again in a moment."), never with the storage words. A queued upload takes a late refusal as "later": its row and its file stay in the queue, and on Android a completion held back so is asked for again with the parts already up.
- Letting a family go is two-phase over `forget_group`: what it hands back is stored, then it is asked again. A guard that can't be stored stops the wipe.
- A not-member wipe keeps the guard and the settings pin. Sign-out deletes the guard with the contact guard.

## Joining

1. `join_first_use`
2. The version 4 joins record is kept.
3. `accept_joining`
4. The guard, the device record, the folders and the settings pin, in that order.

A relaunch finishes from the joins record. Nobody compares words to join.

## Writes and moves

- A family folder's nodes open only through `open_listed_node`, and its writes take keys from the ledger only, at the epoch opened: `new_node_key` (dropped with `forget_node_key` when the server refuses), `writable_node_key`, and `rewrap_node` for a move. Never the personal key path.
- A record signed again (a rename, a copy, a replacement's name) takes its form from the core's `copy_form` over the committed chain, never from the person's own trust set alone.
- Delete forever deletes exactly the row given, in its own workspace: a family's or this account's, never a share's. It is offered where the server's `mayDelete` says so: to a manager, and to others for what is theirs alone (`docs/drive-design.md`, "Who may delete for good").
- Restore puts an item back in place, or under its family folder's own top folder while its folder is in the Trash too.
- Copy stays within its place. Only Move crosses between one's own files and a family folder, as the web's `lib/drive/move-across.ts`:
    - each file is downloaded at the version read and uploaded under the destination's keys, with `moveOf` on begin;
    - the server deletes the source in the transaction that completes the upload. Nothing goes to the Trash, and a source that changed fails `stale` and stays;
    - a folder is made at the destination, its files moved one by one, and the source folder goes to the Trash once it holds only folders. It is never purged.
- A completion refused because a key change reached the file while its parts went up (409 `conflict` with `data.conflicted`, a late `rotating` or `stale`) is waited out: aborted, and sealed afresh. The wait gives up after half an hour, and its row says "Updating this folder…" meanwhile.

### New family folder

Route 21, the core's `area_create_body`, managers only. The core names, seals and signs the top folder and grants its key to every active member; nothing of the folder's keys crosses the FFI. It goes through the staging gate, and is built again over another manager's change (`stale`), three times at most. Once staged, anything thrown while sending is said as kept, never offered as a fresh Create: a second Create would send the first and make a second folder. A kept one another change overtakes is said until read.

## Walks

A key change carried through a folder, node by node, with the core's `rotate_node`. The web's `walks.ts` is the model.

- A device walks only for its own reason: the top folder listed at the run's target under the latest key.
- No batch holds a node beside its parent. The server judges each node on its own, so another device could win the parent while this one wins the child, sealed under a key nobody kept.
- A batch holds the folder's key lock from its first fresh key until each is committed or dropped, and every write that derives a key takes the same lock. Otherwise a write could be sealed under a pending key the server then refuses.
- Only what the server applied is committed (`rotate_commit`); the rest is dropped (`rotate_drop`).
- A page of the work that took no new keys is passed, never asked for again from the start: what can't be re-keyed comes first in the work for good, and would hide everything after it.
- A node the ledger refuses is tried with every key it and its folder have had, when the server kept any and this account manages the family (`rotate_node_with_kept`), before it is called broken.
- A parent in or under a trashed folder is found through the folder's change feed from its start, with no page cap. The children route refuses those.
- A background pass is bound to its session and stops only between batches, never with a batch's keys pending.

## Inviting and letting in

- **Invite** (route 11): the client picks the invitation's id, a fresh lowercase UUID. The core signs the statement (`invitation_sign`) with roles `[members]` or none and an expiry of now + 7 days in whole seconds, worked out once per send; the server takes it within five minutes of its own. `SyncFirst` syncs the family once in its turn and signs again.
- **Let them in** opens a dialog once this device has checked what the invitation gives (the core's `invited_roles`, with the inviter's ML-DSA key from route 6). It says "{first} will manage the family." only when the statement gives `members`. A check that couldn't be made says so, with Try again, and Let them in waits for one that succeeded.
- The roles the dialog showed are held to. An admission whose member list gives the newcomer other roles is never written or sent, a kept one from an earlier press included, and is said as "{first}’s invitation changed. Open Let them in again."
- A statement that doesn't check out gives nothing: a plain member, logged, and nothing said to the person.
- Admitting, in this order:
    1. The newcomer is pinned first-seen (`firstSeen: "family"`). A changed account goes to the changed-account steps.
    2. Any kept admission of theirs is sent before anything new is signed.
    3. Staged through the gate below: the family synced, route 3's head checked against the chain (the core doesn't check `expectedRevision`, so this is the only guard), and route 16's keys and invitation read again. `admit_body` gets no roles of the client's own; the core applies what the statement gives and, for `members`, seals the family's key in the same call.
    4. The clock is read in the family's turn, right before `admit_body`. A statement at or past its expiry gives nothing.
- **Not now** asks once, and turns them down (route 26).

## Kept calls

A roster call is kept on disk before it is sent, sealed by the core, one family call at a time.

### The staging gate

Every roster call goes through one entry point: admissions, roles, the handover, removals, key replacements, the sharing setting, and folders made or deleted.

- Every kept call of the family is sent first. What each came to is kept to be said.
- Nothing new is staged while any is unresolved: "An earlier change to {family} hasn’t reached the server yet. Try again once it has."
- An admission held for keys the account has since replaced, whose person no longer waits on route 16, is retired so it blocks nobody. In the member list just synced it counts as landed, and quietly; otherwise "An earlier admission of {first} wasn’t sent; let them in again." Still waiting, or a read that didn't answer, keeps it.
- A member list that leaves somebody owed a folder's key, whose new keys only Continue takes in, isn't kept: "Someone’s account changed. Press Continue first, then try again." The same is said, and nothing is kept, of a change that would give a folder key to somebody whose new keys no signed link leads to, owed one or not (a new folder). While that person's removal is confirmed on the device, the change waits for that instead.
- Continue takes in everybody it is needed for at once, or nobody. So one function a client works out whom it is for (`offerContinue` on the web, `lookForUnlinked` on the phones), from the list and the keys the waiting change was made from, or both read again where it made no call; what it finds replaces what was found before. When a removal ends because of it, the person it was about is offered too. A read that fails is never taken for "nobody": a removal then stays and goes on later.
- A call brings 256 folder keys at most. What didn't fit is given right after any call that landed with that many, whoever made it, also one sent again later.
- A store or list that can't be read throws. It never reads as empty, so nothing is signed again or skipped.

### Sending

The settings are read afresh before every send, and a failed read sends nothing: the ledger would judge against a pin another device may have replaced. The core then judges the call (`outbox_open`), and the same bytes go each time.

| Answer                  | What happens                                               |
| ----------------------- | ---------------------------------------------------------- |
| No answer, 5xx, 408/429 | The same bytes again, then kept                            |
| `grants-due`            | The owed grants are posted, then the same bytes            |
| `stale`                 | Synced, and signed again over the winner                   |
| `not-member`            | The not-member wipe, which deletes the family's kept calls |

A call that carried a full 256 grants (the core's cap) has more owed. They are filled on route 22 once it lands, once it is found landed, and at the next open (route 3's `due.grants`). That is so whichever kind of call carried them: an invitation or a removal that puts everybody's new keys on the list as well. They go all together, or, where one person can't be given theirs yet, person by person.

### Saying what they came to

- What a kept call came to (a refusal, or a change another one overtook) is written to disk before its entry is deleted, once per outbox id, and wiped with the family.
- It is said until read, and only while its session is the current one.

## Roles and the handover

- Let them manage, Stop them managing and Make them the organizer are each confirmed once, and go. No role waits for a check of their words: the manager rule was dropped 2026-12-01 (`docs/optional-verification.md` 3.6).
- Four operations share route 18: grant, take, billing to them, step down. The operation is kept with the call, so one is never said as another's. Another operation's end is kept to be said, and this one goes on; landed or overtaken, a request the member list already satisfies is done.
- While another is unresolved this one waits, except the handover's billing step, which stays pending with its record unstaged so the next open goes on with it.
- A settings read that doesn't answer is pending only for the caller's own kept call.

### The handover record

Making someone else the organizer is two calls: billing to them, then this account's step down.

- The handover is kept on the device before its first call, and marked `staged` once billing's call is kept. Confirming the same one again leaves it as it is, so a refused or overtaken billing call is never signed afresh.
- One this attempt made and never staged goes when a read before staging throws, so the next open never hands over a handover the screen said failed. Unless billing's call to them is already kept, which is staged in fact.
- Whatever the marker says, billing's call ending marks it staged before its entry goes.
- The next open finishes one stopped between its two calls. A failed sync is never read as done.
- A step down refused for good retires it. Both are organizers then, and Finish handing over to {first} is the person's to press.
- Every attempt judges the freshly synced member list. Billing is given only while this account holds it and no other handover is half done; the step down goes only while the person it was handed to holds billing.

## The stand-in

`docs/groups-design.md` 3.7 is the design.

- **Naming one** is a change of the `standIn` policy, through the staging gate as the sharing setting is.
    - Offered to whoever manages the family, for an active member who doesn't, where `/drive/capabilities` says `identityV3`, asked at each entry to the page: no answer leaves what was known, a no takes the offer away. Unread, or with a policy this app doesn't know, it isn't offered. Ending it needs no switch.
    - The question names whom they replace, and isn't offered while this device has no name for them. It says that the 30 days begin when the stand-in asks. Ending it asks nothing: it takes nothing from anybody.
    - Judged on the list just synced, at every attempt: who manages, who is there, who is named. Somebody the question didn't name is never replaced; somebody named since stays when an earlier one is let go of.
- **Asking and taking over** are offered on the stand-in's own page, where the checked list names them: a page on an older list offers nothing to somebody who was replaced.
    - Their own row asks (route 31, after a question, where `/drive/capabilities` says `identityV3`) or cancels the request while it runs ("Cancel request", route 32, in one tap, whatever the server takes now). The server judges each, and its refusal is said in the words all three apps share.
    - From the moment route 3 gives (`takeover.readyAt`) the page has one button, while `/drive/capabilities` says `identityV3`. The device's clock only draws it: the server judges the press.
- **Taking over** (route 33) is a call of the outbox with a route of its own (`takeover`), kept before it is sent. Whoever makes it doesn't manage the family until it lands, so unlike every other kept call it goes out again for a member too: on the phones from the family's page (`resumeTakeover`), which leaves all else the outbox holds to a manager; on the web with the outbox, whoever it is for.
    - Judged on the list just synced, at every attempt: managing already is done, and not being named any more is refused before anything is signed. Made again over another change or a manager's departure, three times at most.
    - One kept from before goes first, and its end is the answer to a press: never two refusals for one. One that had landed says nothing of who manages now: a press goes on to the list, and one sent again by itself says "You now manage" only where route 3 has this account managing. Where that answers not-member, the family is let go of.
    - The new key is sealed to each manager by the key their entry names (`listedKemPublicKey`, else `identity`'s), and to nobody route 3 no longer counts as active.
    - It opens no family key and takes nobody else's new keys. This account's own go on the list, signed for with the ones it named.
    - Once it landed the list of families is read again, and a manager's work begins when that says so.
    - Tests: `taking-over.db.test.ts`, `take-over.test.tsx`; `TakingOverTests`; `FamilyTakeoverTest`, `TakeOverTest`; the core's `roster_calls/tests/takeover.rs`.
- **"I'm here" ends a take-over** (route 32), and only what a person does sends it: HushOS on screen again after it was away, unlocked by hand, signed in to by hand, a notice tapped. Nothing in the background does.
- An act is noted when it happens, for the account signed in then. The drive may open seconds later: were it another account's by then, it says nothing, also through the last account's families while those are still read.
- It goes by the newest list of families (route 2), whoever in the app read it, never by what is on screen. No timer starts anything.
- The first list after an act settles which families it is about. One that names a take-over may be up to five minutes old. One that names none counts only if it was asked for since the act, as one could have begun after an earlier one.
- So a phone asks for the list anew each time it comes back on screen, also within the minute an earlier one is otherwise reused. On the iPhone the notice came to the extension, and the app never hears of it. The Mac asks each minute. The minute between two passes over every family is the passes' own: such a list alone doesn't put the next one off.
- It holds ten minutes, and ends with the app leaving the screen, a lock and a sign-out.
- Before each stop, and after every wait, it asks again whether HushOS is still on screen and unlocked, in the same session and account.
- A stop that got no answer is owed: it goes again with the next new list or finished check, then with the next act. One refused because the session is over ends the session, as any other request does.
- An answered stop, and news of a take-over, outdate every list asked for so far, whenever its answer comes, on screen or not. Only on screen are the list and the family read again. They say themselves what is so.
- Whether this account can still sign there is one answer (`ownKeys`) for the app and for the page's Stop the takeover: held, none, or not known yet. Not known sends nothing and stays owed. A family this phone refuses, or was shown differently, counts as held. The page asks it for the take-over it shows, which is route 3's.
- The badge Stand-in comes from the signed list. Who is taking over, and from which day, is the server's word.
- Route 6 gives `listedKemPublicKey` where a member's entry still names an earlier identity's ML-KEM key. Only a take-over seals to it; every other call goes on using `identity`'s.
- **Notices** are the core's words (`push_takeover_notice`), from the family as route 3 has it now, over the session the event was read over: no vault opened, no list accepted. With App lock on they name nobody, and only what a manager has to act on is said. Without an answer it is the general line. Reading takes a while, so right before one is posted, and before it takes an earlier one's place, the app looks again: with that session or its notifications gone, or App lock switched meanwhile, no words read before are shown. A later one about a family takes the earlier one's place, and a tap opens that family's page.
- Tests: `HereTests`, `HereTest` (the same cases on both phones), and a notice's way to its page in `PushOpeningTests`, `PushOpeningTest`. Whom a notice's words are for is in `PushRegistrarTests` and `PushOpeningTest`.

## Leaving

Route 20, the web's `family-leave.ts`.

- It is held back with the web's reason: "Make someone else the organizer first." or "Let someone else manage the family first."
- `ends-lapsed` names the plans, and the next press confirms them by id.
- A second press while one is under way sends nothing.
- A leave that lands runs the not-member wipe. The account's plan and storage are then read again.

## Sharing from family folders

`docs/family-sharing-design.md`.

### The setting

The core's `policies_body`, staged through the gate and sent on route 7, managers only, judged on the member list just synced. Narrowing asks first. A list with `unknownPolicies` is never changed.

### A share or link

- It is a family write, with a record the core signs (`family_share_record`) sent as `record`. A 409 `family-sharing` means the setting doesn't allow this person. The 409s `member`, `shared-by-other`, `too-many-shares` and `too-many-links` are said in plain words.
- It gets no entry in the personal settings ledger. Its entry goes on the folder's sealed `family-shares` document: `[recordDigest, addedAt, nodeId, grantee]`, the grantee a user id or `link:<id>`, one live entry per item and grantee. A role change replaces the pair's entry in the same edit.
- The list is read, checked, changed, signed, sealed with its key version, and PUT over the version read. A `stale` answer reads again and redoes the change. A key change checks the family and tries once more.
- A list that couldn't be written after the share was made leaves the share standing, and says so.

### Ending one

- Every entry of the pair comes off, whatever record the server serves. It is done when none is on the version written, or at once when the list holds none.
- A 404 `ended` is done. No definite answer owes the removal before the error is said. Any other refusal changes nothing and owes nothing. What is owed is tried again later, and sharing the pair again drops it.
- The item gets new keys: a rotation of that node, walked with the family's carry. 403 `forbidden` means it is the folder's top, 409 another key change; both stay due. A manager's device re-keys what is due after each family check, first finishing an item's change route 25 still names (a member's device only one it started); a top folder gets Replace keys.
- In My files, the ledger entry leaves before the DELETE, and is put back only when the server definitely refuses (409 `conflict`: shared again since).

### The device's mark of each list

- It is kept whole, its `records` too, and only moves forward. A signed list's mark is kept only once its PUT landed.
- **Only a family check's read counts what a list holds as seen.** Every other read and write moves the version and digest alone, because it may have read the list while someone who left was still on the member list.
- Every member's device reads each writable folder's list at each family check, since any of them may walk the folder's key change. Marks are kept only when nobody has left unmarked, asked before the lists and again after, at the same member list version. Shares outlive their maker only where they were seen listed while the maker was in the family.
- Marks and owed removals are written only while their session stands, so late work puts nothing back after a wipe.
- Every read passes the document's number (the version it opened under) to the core, and the mark keeps the highest one it took a list at. That number is kept apart from the rows, where a build from before it can't drop it, and only ever raised. Merging marks drops rows more than 2^32 versions above it.

### A list written out of turn

The rules are `docs/family-sharing-design.md`'s ("A list written out of turn").

- A list the core refuses as out of turn (`UNLINKED_LIST`, `GAP_WRITER_LEFT`) is repaired on a manager's device: `family_shares_repair` over the managers' live shares (`GET /groups/:id/shares`) and the removals this device still owes, sealed at the next number, PUT over the one read, the mark kept once it lands. Then the list is read again, at most three repairs a read. A member's device gets 403 and repairs nothing. An older copy (`OLDER_LIST`) is never repaired.
- **An answer with something missing is no answer.** "Nothing shared" has to be said: a document read holds `document` (null: none yet), and the managers' list holds `shares` and `links`, each row its item and its `record` (null where it has none). Anything less stops the walk, the edit or the repair with nothing signed, since a list signed from it would drop live shares. A record that is there has its statement. Every release's server sends them all. What the device keeps itself is held to the same: its mark or the removals it owes, there but unreadable, and it repairs nothing; the shared items wait.
- A key change met during a repair is this device's to catch up with: an edit checks the family again and tries once more, a walk waits, to finish here.
- A walk is judged by its starting mark less the rows no list at the served number could have, once the newest mark took the list. A repair lets go of those rows, and they would refuse every list it writes.
- It runs in every list update, at each family check's read, in a walk's batch, and before a roster call gathers the folder.
- In a walk, while the list waits, items with a share or link wait, with everything below them, and the rest get their new keys. None of those is tried, so none counts as an item that can’t take the new keys. So do they wait on a device whose mark has no number and meets `OLDER_LIST`. The walk ends as a wait, not a failure: no attempt counted, tried again in two minutes while the app is open (by the background work too, when it runs then) and at the next hourly check with it closed, and said with the key change: "A manager’s device needs to update this folder’s sharing first. Until then it can’t be shared, or a share ended, from here." (a manager's device whose repairs kept losing: "HushOS tries again by itself."). An item's own key change answers busy.
- A walk a removal has to finish walks again on a wait, ending what the list can't vouch for and leaving the list as it is.
- Shares still live that a repair left off are said once to that manager: "Some shares of “Beach” in “Family” will end. If someone loses access, share with them again.", or "Some shares in “Family” will end. …" when an item can't be named or there are more than three. Nothing when none. Said once the edit the repair was part of is through, without the shares that edit lists: one just made is live before the list names it. The phones keep them on disk until the family is on screen, since a check with the app closed may do the repair, and wipe them with the account.

### The folder's links for adding files

`docs/editable-links-design.md` 19. Their list is the folder's `add-links` document.

- Every key change of a folder reads it and carries it on, built again after a refusal included.
- A device keeps the highest version of it that it read, per account and folder, until sign-out. Only a list that opened raises it, whether or not the change lands or can be made at all (the core's `links_read_here`), never a number the server said. Where the store can't be read at that moment it stays as it is.
- A key change is given that version (`links_seen`), taken before the folder is read. An older list goes on empty, as one that doesn't open does. Nobody is told: its makers' devices put the links back.

### Shares in a walk

- The list is read again for every batch, after that batch's page of work, so a share listed meanwhile is carried.
- Every batch is judged by the mark as the walk began: one that moved with each batch would let a list read twice pass what its first reading refused. The list must still follow the newest mark kept: an older one stops the walk and ends nothing; one written out of turn is repaired or waits (above).
- A list that can't be opened ends the grants it judges. It is written again once, empty, and its mark kept once that PUT lands.
- A link the core couldn't seal again counts as ended, never as one of those left by someone who left.

### What people see

- A received share says "From Maya in Lindqvist family". It is Unverified only when the core's `share_record_check_as_grantee` fails, and that takes the place of the item's own mark.
- Who can open, in Info: everyone in the family, then each person once by the nearest grant ("Ana Ruiz, through “Taxes”"), and "Anyone with the link". The path goes up at most 64 steps. A read that failed, or a folder that can't be found, says it isn't everyone, with Try again, never the family alone.
- A row says only the item's own people or link, as in My files.
- The share sheet lists "Everyone in {family}" as Family, and this account as "Family member", never Owner.

### Without location and camera details

- The copy's share or link goes on the version's own route, with its own record and list entry. Once the server made it, the copy stays, listed or not.
- A photo that can't be cleaned any more stops the share. The original is never shared in its place.
- Replace and delete asks once who could already have the photo is read: the family first, then everyone outside it on the way up, ended links included. When not all of it could be read, that is said first.
