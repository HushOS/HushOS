# What a folder can do

Every client shows My files, a family folder and something shared with you through one folder screen: the web's `FolderView` (`apps/web/src/components/drive/folder-view.tsx`), iOS's `FolderView` (`apps/ios/App/Drive/BrowseView.swift`) and Android's `BrowseScreen` (`apps/android/.../ui/drive/FilesScreen.kt`). What that screen offers for an item is decided in one place on each client, from the table below, and nowhere else: no other check in the screen, its menus, its selection bar, its details or its previews turns an action on or off. Each client has a test that pins this table, so a change to one client that the others do not share fails.

## Where the item is

- **Mine**: in My files.
- **Family**: in a family folder. It may be **writable** on this device, **read-only** (this person may not write there, or this device cannot check the family's keys), or **waiting** (a key change has not reached this folder yet: nothing is added until it has).
- **Unknown** (iOS only): before this person's own workspace has loaded, an item could be theirs or shared, so it offers Open and Info alone. The web and Android know the workspace before they draw a folder.
- **Shared**: shared with this person by someone else, by account or opened from a link they saved. It may be writable (an editor) or not (a viewer).

## The table

| Action                                                                               | Mine | Family                | Shared                                       |
| ------------------------------------------------------------------------------------ | ---- | --------------------- | -------------------------------------------- |
| Open, preview, download, send a copy (Open in)                                       | yes  | yes                   | yes                                          |
| Info / details                                                                       | yes  | yes                   | yes                                          |
| Versions (restore and delete an earlier version: as Rename)                          | yes  | yes                   | editor                                       |
| Copy (within the same place, and out of a family folder where a move is refused (6)) | yes  | writable              | yes                                          |
| Keep on this phone (phones)                                                          | yes  | yes (1)               | yes                                          |
| Rename, move, colour, delete                                                         | yes  | writable              | editor                                       |
| Upload, paste (an upload waits out a key change in the queue)                        | yes  | writable              | editor                                       |
| New folder                                                                           | yes  | writable, not waiting | editor                                       |
| Edit a file in place (each save is a new version)                                    | yes  | writable, not waiting | editor (phones: editor of a folder above it) |
| Convert, edit pages, extract, compress (results land beside the source)              | yes  | writable, not waiting | editor of a folder above it                  |
| Tags (2)                                                                             | yes  | writable              | no                                           |
| Share with people, links                                                             | yes  | allowed (3)           | no                                           |
| Remove location and camera details, as Share and New link go to a photo (5)          | yes  | allowed, writable (5) | no                                           |
| Who can open (Info and the list's column, "Shared with" on the web)                  | yes  | yes (3)               | no                                           |
| Save a copy to My files                                                              | no   | no                    | yes                                          |
| Report                                                                               | no   | no                    | yes                                          |
| Restore, delete forever (from the Trash)                                             | yes  | writable              | no (4)                                       |

1. A kept copy goes with the family. It is recorded as that family's, comes down only through the family folder's own client after an accepted check, and is deleted in the same step that forgets the family's keys: when this account is removed, leaves, or the family ends, and for one folder when the family no longer has it. A phone that is offline finds out at its next check. A check that gets no answer, or is refused, deletes nothing and refreshes nothing. A whole family folder is kept from its menu on the family's folders page.
2. Each family folder has one tag list, the family's: everyone in the family sees it and, where they may write, changes it. It is the folder's sealed workspace document, under the folder's key like the personal list under the workspace key (sealed, not signed). A key change re-seals it together with the member list, not item by item in the walk, so a walk still on its way to an item holds up nothing, as with a colour. A read-only folder shows its tags but offers no change to them, and each client refuses a tag write there before any request. The Tags page (phones: the tag views) lists My files' tags and each family folder's under its place, "<family> › <folder>"; tags with the same name in two places are two tags.
3. When the family's sharing setting lets this person share (No one, Managers or Everyone, chosen by its managers on the family's signed member list), the folder is writable and no key change is waiting: a share's record is signed and put on the folder's list under its key as it is now (`docs/family-sharing-design.md`). Who can open on a family item names the family and everyone it is shared with, for every member, whether or not they may share: in Info (the folders above it included, links past their end date left out, and "Couldn’t load everyone who can open this." with Try again when part of it didn't load) and in the list's column, drawn from the folder's live shares and links (`GET /drive/workspaces/:id/grants`), where each item shows its own people and link. On the web an item nothing is shared from reads as the family's name (nothing at all until the server has answered) and one under a shared folder as "Same as folder"; the phones' rows, as in My files, then show nothing.
4. What an editor trashes in someone else's folder goes to its owner's Trash, never this person's.
5. Where Share is, and the folder is writable with no key change waiting, since the cleaned copy is saved beside the photo. Replace and delete the original needs edit in place and delete too, every version this person's to delete, and names the family and everyone the photo is shared with before it asks (`docs/editing-design.md`, "As built: cleaned share copies").
6. Only Move crosses between My files and a family folder, or between two family folders. Out of a family folder a member who doesn't manage it moves only what is theirs alone (`docs/drive-design.md`, "Moves across workspaces"). Where none of what they picked may go, the move itself offers a copy instead: a download and a new upload, theirs from then on, taking its whole size where it goes. No menu has it. On the web so far; the phones show the server's sentence.

A cell that reads "no" for a reason the code can name says so here, and the change that turns it on edits this table in the same pull request.

## Adding to someone else's folder

What an editor adds is made in the owner's drive: its ids are derived in the owner's workspace, it is wrapped under the folder's key and signed by the editor, and it counts towards the owner's storage. The role is the one the server uses, the share nearest the item (`packages/db` `accessFor`): its own, then each folder up, and two on one item are the viewer's. A tool's result also needs its folder to be an editor's, so a file shared on its own, or one that may be edited inside a folder that may only be viewed, offers no tool.

The owner may have ended the share, made it a viewer's or changed the folder's key since the folder was drawn. The server decides at begin and again at completion, and a file kept beside another after a version race needs an editor's role in that folder, not only on the file; a refusal fails that upload and says so; nothing goes into this person's own files instead. The web also asks for the share and the folder again right before anything is sealed for it (`openForWriting`, `lib/drive/shared-folder.ts`), waits a key change out in the queue, and says a full drive is the shared folder's, without offering to make room in this person's own.

## Lists outside the folder screen

Home (Recent and a tag's list), search, the Trash (My files' and the family folders') and Shared with me show items away from their folder. Each row offers what this table gives its own place, decided by the same function as the folder screen, and each action goes through that place's own client and its write checks, as on the folder's page: a family folder's file on Home is renamed, moved, tagged and trashed by its family folder's client, and offers no change where this device may not write there. A file tool's result lands beside the item, in its folder, which is resolved first; a key change still on its way to that folder (or a folder this device doesn't know) holds the tools back.

A list can hold items of several places at once, which a folder never does. A selection across places offers what each item does in its own place (rename, colour, trash, download), but not what is picked in one place: a folder to move or copy into, a tag list, the folder a tool's result lands in. Home on the web is such a list: Recent and From others are one selection, where the top of something shared with you follows the table's row for it and so is never moved, copied or trashed.

The Trash is one screen per client, for My files and for the family folders beside it (the web's tabs, a segmented control on the phones, shown only to someone in a family): the web's `TrashView` with a `TrashPlace` (`lib/drive/trash-place.ts`, `useMyTrash` and `useFamilyTrash`), iOS's `TrashView` and Android's `TrashScreen` with theirs (`TrashPlace.swift`, `TrashPlace.kt`). Each client's place says only what really differs:

- **What is listed.** The family's is every family folder's Trash together, newest first. A folder that didn't open on this device isn't in it and is said to be missing, so the Trash is never called empty over it. On the phones so is a single row that didn't open in a folder that did: one inside a folder that is deleted goes with it, and the confirm says which go and which stay. A row of another workspace than the one asked about is never listed, whatever the server sends.
- **What may be done.** Restore by `restore`. Delete forever by `restore` and the row's own `mayDelete` from the server; Empty Trash only when every row it would take has it. Delete earlier version asks the version's `mayDelete` the same way. A row in a family folder this device may not write offers nothing, is left out of a selection and of Empty Trash, and the line under the list says why it stays.
- **Where a request goes.** Through the row's own folder's client, whose write state is asked again right before each request; never this account's own for a family's row, and never a family's folder from My files' Trash. A run is held to the session and the Trash it began in, and asks again before every request, the retry of one included, and after a key is wrapped. Once a sign-out starts, the device locks, or the family is left or refused, the run is over for good, whoever unlocks or whatever family is opened again since: nothing more is sent and a late answer shows nothing. A family check that gets no answer keeps the rows on screen and takes no write until one is accepted (the web's `refuseTrash`).
- **Where an item goes back.** To its folder. While that is in the Trash too, to the top of its own place: My files, or its family folder, its key wrapped again there. That wrap waits for a key change like any other (the server answers 409 `rotating`, and the item stays in the Trash); back in its own folder no key moves, so a key change holds up neither that nor a delete.
- **The words.** In the family's Trash a delete is "for everyone in the family", and what is in it counts towards the family's storage until it goes.

Shared with me lists the top of each share received, with nothing of its owner's above it here. An editor's may be renamed, coloured and have its earlier versions handled; Move and Copy have no folder of the share to go to, and Move to Trash would take it from its owner's drive for everyone it is shared with, so all three are done inside the shared folder.

## Each client

- Web: `apps/web/src/lib/drive/folder-capabilities.ts` (`folderCapabilities`), test beside it.
- iOS: `HushOSKit` `FolderCapabilities` (or the app's `Drive/FolderCapabilities.swift`), Swift Testing suite beside it.
- Android: `ui/drive/FolderCapabilities.kt`, JVM test beside it.

While the server no longer serves the installed version (`AppUpdate`), the phones offer less than the table in every place: a file kept on the phone opens, goes to another app and comes off the phone, and nothing else is offered.

All three take the same inputs (where the item is, whether this device may write there, whether a key change is pending, whether the family's setting lets this person share, whether the person is an editor of a share) and give the same answers, cell for cell.
