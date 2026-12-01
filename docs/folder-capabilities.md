# What a folder can do

Every client shows My files, a family folder and something shared with you through one folder screen: the web's `FolderView` (`apps/web/src/components/drive/folder-view.tsx`), iOS's `FolderView` (`apps/ios/App/Drive/BrowseView.swift`) and Android's `BrowseScreen` (`apps/android/.../ui/drive/FilesScreen.kt`). What that screen offers for an item is decided in one place on each client, from the table below, and nowhere else: no other check in the screen, its menus, its selection bar, its details or its previews turns an action on or off. Each client has a test that pins this table, so a change to one client that the others do not share fails.

## Where the item is

- **Mine**: in My files.
- **Family**: in a family folder. It may be **writable** on this device, **read-only** (this person may not write there, or this device cannot check the family's keys), or **waiting** (a key change has not reached this folder yet: nothing is added until it has).
- **Unknown** (iOS only): before this person's own workspace has loaded, an item could be theirs or shared, so it offers Open and Info alone. The web and Android know the workspace before they draw a folder.
- **Shared**: shared with this person by someone else, by account or opened from a link they saved. It may be writable (an editor) or not (a viewer).

## The table

| Action                                                                               | Mine | Family                | Shared                                         |
| ------------------------------------------------------------------------------------ | ---- | --------------------- | ---------------------------------------------- |
| Open, preview, download, send a copy (Open in)                                       | yes  | yes                   | yes                                            |
| Info / details                                                                       | yes  | yes                   | yes                                            |
| Versions (restore and delete an earlier version: as Rename)                          | yes  | yes                   | editor                                         |
| Copy (within the same place; only Move crosses between My files and a family folder) | yes  | writable              | yes                                            |
| Keep on this phone (phones)                                                          | yes  | not yet (1)           | yes                                            |
| Rename, move, colour, delete                                                         | yes  | writable              | editor                                         |
| Upload, paste (an upload waits out a key change in the queue)                        | yes  | writable              | editor (web: not yet (2))                      |
| New folder                                                                           | yes  | writable, not waiting | editor (web: not yet (2))                      |
| Edit a file in place (each save is a new version)                                    | yes  | writable, not waiting | editor (phones: editor of a folder above it)   |
| Convert, edit pages, extract, compress (results land beside the source)              | yes  | writable, not waiting | editor of a folder above it (web: not yet (2)) |
| Tags (3)                                                                             | yes  | writable              | no                                             |
| Share with people, links, Who can open                                               | yes  | not yet (4)           | no                                             |
| Save a copy to My files                                                              | no   | no                    | yes                                            |
| Report                                                                               | no   | no                    | yes                                            |

1. A kept copy has to go with the family: leaving it or being removed deletes it, and it is fetched with the family folder's keys. Neither phone does that yet (iOS: `Offline.forgetUnshared` would delete it as "no longer shared"; Android: `FamilySync.wipe` keeps it).
2. The web adds nothing to a folder shared with this person; the phones do, for an editor.
3. Each family folder has one tag list, the family's: everyone in the family sees it and, where they may write, changes it. It is the folder's sealed workspace document, under the folder's key like the personal list under the workspace key (sealed, not signed). A key change re-seals it together with the member list, not item by item in the walk, so a walk still on its way to an item holds up nothing, as with a colour. A read-only folder shows its tags but offers no change to them, and each client refuses a tag write there before any request. The Tags page (phones: the tag views) lists My files' tags and each family folder's under its place, "<family> › <folder>"; tags with the same name in two places are two tags.
4. Family sharing, chosen by the family's managers: `docs/family-sharing-design.md`.

A cell that reads "no" for a reason the code can name says so here, and the change that turns it on edits this table in the same pull request.

## Each client

- Web: `apps/web/src/lib/drive/folder-capabilities.ts` (`folderCapabilities`), test beside it.
- iOS: `HushOSKit` `FolderCapabilities` (or the app's `Drive/FolderCapabilities.swift`), Swift Testing suite beside it.
- Android: `ui/drive/FolderCapabilities.kt`, JVM test beside it.

All three take the same inputs (where the item is, whether this device may write there, whether a key change is pending, whether the person is an editor of a share) and give the same answers, cell for cell.
