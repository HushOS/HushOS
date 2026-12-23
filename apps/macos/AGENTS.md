# HushOS for the Mac

- HushOS in Finder, and a small window for what Finder can't do: sign in, the account, sign out.
- In development. No release carries it, and its version is fixed at 0.1.0 (`docs/client-design.md`, sections 7 and 8).
- The repository's root `AGENTS.md` applies here too, and `apps/ios/AGENTS.md` for what is shared.

## What is where

| Folder   | Target                                 | What                                                    |
| -------- | -------------------------------------- | ------------------------------------------------------- |
| `App/`   | `HushOS` (`com.hushos.app`)            | The window, the menu bar item, the session (`MacModel`) |
| `Files/` | `HushOSFiles` (`com.hushos.app.files`) | Only its icons and settings: the code is `../ios/Files` |

- The kit (`../ios/Packages/HushOSKit`) does the rest, as on the iPhone. The bundle ids and the app group are the iPhone's, so one App Store listing can hold both.
- `HushOSMac.xcodeproj` comes from `project.yml` (XcodeGen) and isn't committed.

## Build and run

```sh
bun run core:apple                               # the Rust library, once and after a change to the crates
bun run macos:build                              # compiles, unsigned: CI does this
DEVELOPMENT_TEAM=<team id> bun run macos:run     # signs for this Mac and opens it
```

- The gear is **More, Use your own server**: a debug build takes `http://localhost:<port>`.
- Never test with a real account. `verify-hushos` starts a server with a made-up one.

## The window is the system's

- Form rows, sheets, alerts and buttons are macOS's own (`.formStyle(.grouped)`). The first version was the phone's layout in a window, and the owner turned it down (2026-12-03).
- HushOS is in the words, the mark and one blue, on the window's main button (`MainButton`). The system writes white on that button, unreadable on our blue in the dark, so the word's colour is set on the word itself. A style on the button doesn't reach it.
- The app icon is `App/AppIcon.icon` (Icon Composer). A square picture, as the iPhone's, is put in a grey frame.

## Finder

- **The person turns it on.** macOS adds the location switched off, and only Enable in Finder turns it on. The window shows that bar (`EnableStep`) and asks every two seconds until it is on. The account signing in again finds it still on.
- **The folder is opened while it is held** (`startAccessingSecurityScopedResource`). Without that the sandbox refuses, and nothing says so.
- **Leaving keeps what never reached HushOS** (`preserveDirtyUserData`). The system moves it to a dated folder, and the app shows it. Everything that came from the account goes.
- **Leaving isn't over until the location is gone.** `MacModel.leaving` is set before the session goes and cleared once macOS has no location of ours. Until then each launch, and each try to sign in, finishes it (`finishLeaving`).
- **A drive the server refuses takes its location with it**, unless something in it waits to be sent, and it is back once the server serves the drive: the iPhone's rule and code (`FilesDomain.letGo`, "Whose location it is" in `apps/ios/AGENTS.md`). The owner record and the families' locations stay. A file HushOS can't save (a `.rtfd`) keeps the location while it is there; one it never sends doesn't. The app adds the location again, so only while it runs.
- **Whose location it is** is asked before it is shown as ready or opened (`FilesDomainOwner`): every account's has the one name, and a replacement can fail.
- **A start shows the drive only after `SessionLaunch.claim`.** Refused (whose data is here can't be told, the last account's didn't go) ends at the sign-in page: asked again at once it says the same.
- **A session in doubt opens nothing** (`SharedKeychain.sessionInUse`), and both are asked again after the wait for the folder's address.
- **Nothing tells Finder to look but the app.** It signals every 30 seconds while it runs, in the menu bar too. With the app quit, opening and saving work (the system starts the extension), and nothing made elsewhere arrived (none in 150 s, 2026-12-04), so the server sends word of it (below). **Open at login** (`SMAppService`) starts it without its window.
- **With the app closed, a push does it** (`FolderPush` in HushOSKit, `docs/devices-design.md` 13). The token is PushKit's, and only the app gets one: the Finder extension's App ID has no push permission, and asking there gives nothing. Needs `com.apple.developer.aps-environment`, which the project sets. The relay has to know `apns-files`, and sends at priority 5: Apple refuses 10.
- **macOS takes that push when it likes.** In seconds while the folder is in use, and within a second of it being opened. Left alone, it held one for 57 seconds, one for 12 minutes and one for 25 (2026-12-04, a development build, which has Apple's test connection almost to itself). `log stream --debug` on `apsd` shows the topic go from `opportunistic` to `enabled` and back.
- The menu bar icon's drawing is 18 points wide, as it is shown. macOS shrinks a larger one only while it is the label's plain picture, and once showed it 539 wide across the bar.
- The sidebar's icon is a symbol in the extension (`Files/Assets.xcassets/hushos.mark.symbolset`), named by `CFBundleSymbolName`. A symbol is one outline: overlapping shapes cut each other. It needs its small, medium and large drawings: Finder takes the large one, and a missing one isn't made from another. Their heights are those of Apple's `house`.

## Saving from Finder

The rules are the shared client's (`crates/hushos-client/src/disk.rs`), carried out by `DiskSaver` and `Vault+Disk.swift` in the kit. The iPhone's Files app goes through the same.

- **A save names the version it started from** (`baseVersion`), and the server refuses it over any other. Then theirs stays the file, and what was saved here goes beside it as `Budget (conflicted copy, Mac 2026-12-04).xlsx`.
- **A file deleted meanwhile is a file again**, under its name, where it was or else at the top. Answering `noSuchItem` would let the system delete what was just saved.
- **The system asks again when it heard no answer.** `DiskJournal` (`local/disk-saves.json`: ids, and a digest of what each version was) holds what was sent, so a save that landed is no conflict and a new file isn't made twice. Once answered it gives no leave to go over that version, which somebody may have gone back to. It only tells the same bytes when they come again, which aren't sent twice. Never tell them by size and date. Without it there is a copy too many, never one too few.
- **A save can be overtaken before its answer comes.** The server answers with the newer version, and the system is told to fetch it. Taken for what is on disk, the next save would go over it.
- **Missing from its folder is not gone.** The extension starts cold, knowing only where an item was. The feed says where it went, or that it is gone (`Vault.now`).
- **Every answer names the file's version.** The server leaves it out of its answer to a rename or a move, and a save signs the name again: `NodeView.keeping` puts it back. Without it each save made a conflict copy.
- **Contents before a new name or place**, when they come in one call. Over someone else's save, theirs keeps its name and the copy takes the new one.
- **A name that is taken is the system's to settle** (`DiskCollision`): it knows what it is about to delete.
- **What HushOS has nowhere for stays as it is on this Mac:** tags, a file's own dates, extended attributes, whether it runs. They are handed back as still to do, twice, and the system leaves them alone. Acknowledged, it writes HushOS's answer over them.
- **What the Mac and its apps leave behind isn't sent** (`stays_on_disk`): `.DS_Store`, lock files, half downloads, links. Never a name a person might give a file. As the location goes, macOS doesn't count a lock file (`~$…`, `.~lock.…#`): one by itself goes with it. A half download does count: macOS puts it in a dated folder beside the location, whatever else is there with it, and the app shows that (2026-12-23).
- **Take a worktree's Mac build off macOS's records before the worktree goes** (`lsregister -u` with the path of its `HushOS.app`). macOS uses one copy of the extension for each identifier, and among equal versions it may pick one that was deleted: "HushOS couldn't be added to Finder", with "No provider found" in fileproviderd's log. Eleven such records were in the way on 2026-12-23.
- **A document that is a folder** (`.rtfd`, an app) is refused, with words. The system hands it over as one item and wants one regular file back for it.
- **Deleting goes to HushOS's trash**, from Finder and from `rm`. Nothing is deleted for good.
- **What can't be saved is in the window**, from the extension's own list (`DiskRefusals`), and what is on its way from the system's count (`globalProgress`). The system's list (`enumeratorForPendingItems`) leaves out what never got in. Both lists are written and read for the account signed in alone.
- **Finder stops trying** when there is no connection or no room. The app tells it at every check the server answers, and every five minutes for room (`FilesDomain.resume`).

## Families

- The rules every client keeps are in `docs/families-clients.md`, and the code in `apps/ios/docs/families.md`: read both before changing family code. Below is only what is the Mac's own.
- **Each family is a location of its own**, named after it, read only. The code is the iPhone's (`FamilyFileProvider`, `FamilyFilesDomains`); the app runs the check that adds one (`FamilySync.locate`, `MacModel.readFamilies`): every five minutes, and every 30 seconds while the window is open. It asks for no Enable of its own once HushOS has one.
- **Only a family checked here is put in Finder.** One that was never joined says **Join on the web**: the Mac has no screen that shows whose family it is.
- **Locked, not refused afterwards.** A family's items are declared without writing, so macOS refuses before anything changes. The phone can't do this: Files fails to put such an item in place.
- **Each location has a process of its own**, and the app is another: on the iPhone one extension serves them all. What they share on disk is changed under a lock, never written over whole. The index of which folder an item is in was (`ParentIndex`), and a family's file that was in Finder wouldn't open.
- **The top of a location can't be locked.** What is put there stays on this Mac, and the window says so (`DiskRefusals`, with the family).
- **A family left takes its location in seconds**, and what was only on this Mac is kept and shown (`LeftBehind`): often the Finder extension finds it first, so each is noted on disk, for the app to take. One the server still lists goes only when it says not-member again a minute or more after the first time (`FamilySync.notMemberStill`).
- **Downloads are decrypted in the shared folder** (`Unbacked.familyCopies`), as the drive's are, so a sign-out reaches one that was cut off. Only the extension's: the app would sweep away what the extension is writing.
- Nothing pushes for a family: changes arrive about every minute while the app runs. The push would have to name the family to Apple and the relay.

## Not there yet

- Documents that are folders
- Undo of a delete from Finder: the item is in HushOS's trash, not the Mac's
- A kind of its own at the server, which knows web, ios and android: a Mac describes itself as `ios`, named "Mac", and without a signing key, so it is never offered to approve a sign-in. Its requests say `macos/<version>`.
- A passkey or another device as the second step: codes, backup codes and the phrase are
- Making an account, recovering one, kept files, updates
- Saving into a family's folder, joining one, and what any member's device does for a family on the phone and the web (a key change carried through its folders)
- Tests of its own: what it does is the kit's, whose suite runs on a Mac (`DiskSavesTests` for saves)
