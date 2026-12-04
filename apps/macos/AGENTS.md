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
- **Whose location it is** is asked before it is shown as ready or opened (`FilesDomainOwner`): every account's has the one name, and a replacement can fail.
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
- **What the Mac and its apps leave behind isn't sent** (`stays_on_disk`): `.DS_Store`, lock files, half downloads, links. Never a name a person might give a file.
- **A document that is a folder** (`.rtfd`, an app) is refused, with words. The system hands it over as one item and wants one regular file back for it.
- **Deleting goes to HushOS's trash**, from Finder and from `rm`. Nothing is deleted for good.
- **What can't be saved is in the window**, from the extension's own list (`DiskRefusals`), and what is on its way from the system's count (`globalProgress`). The system's list (`enumeratorForPendingItems`) leaves out what never got in. Both lists are written and read for the account signed in alone.
- **Finder stops trying** when there is no connection or no room. The app tells it at every check the server answers, and every five minutes for room (`FilesDomain.resume`).

## Not there yet

- Documents that are folders
- Undo of a delete from Finder: the item is in HushOS's trash, not the Mac's
- A kind of its own at the server, which knows web, ios and android: a Mac describes itself as `ios`, named "Mac", and without a signing key, so it is never offered to approve a sign-in. Its requests say `macos/<version>`.
- A passkey or another device as the second step: codes, backup codes and the phrase are
- Making an account, recovering one, families' folders, kept files, updates
- Tests of its own: what it does is the kit's, whose suite runs on a Mac (`DiskSavesTests` for saves)
