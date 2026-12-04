# HushOS for the Mac

- HushOS in Finder, and a small window for what Finder can't do: sign in, the account, sign out.
- In development. No release carries it, and its version is fixed at 0.1.0 (`docs/client-design.md`, sections 7 and 8).
- The repository's root `AGENTS.md` applies here too, and `apps/ios/AGENTS.md` for what is shared.

## What is where

| Folder   | Target                                 | What                                                                                               |
| -------- | -------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `App/`   | `HushOS` (`com.hushos.app`)            | The window, the menu bar item, the session (`MacModel`)                                            |
| `Files/` | `HushOSFiles` (`com.hushos.app.files`) | Only its icons and settings: the code is `../ios/Files`, with `FilesDomain.readOnly` true on a Mac |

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
- **Read only**, until saves move to the shared client. Finder goes by `fileSystemFlags`, and the item's version says whether it is read only, so that a change to that reaches items Finder already has.
- **The top folder can't be closed.** macOS leaves it open whatever the item says. A file put there is refused by `createItem`, with words Finder shows on its cloud mark, and stays where it is. It is never answered as gone: it may be the only copy.
- **Leaving keeps what never reached HushOS** (`preserveDirtyUserData`). The system moves it to a dated folder, and the app shows it. Everything that came from the account goes.
- **Leaving isn't over until the location is gone.** `MacModel.leaving` is set before the session goes and cleared once macOS has no location of ours. Until then each launch, and each try to sign in, finishes it (`finishLeaving`).
- **Whose location it is** is asked before it is shown as ready or opened (`FilesDomainOwner`): every account's has the one name, and a replacement can fail.
- **A session in doubt opens nothing** (`SharedKeychain.sessionInUse`), and both are asked again after the wait for the folder's address.
- `.DS_Store` and the like are left on the Mac (`excludedFromSync`), and are no failure.
- **Nothing tells Finder to look but the app.** It signals every 30 seconds while it runs, in the menu bar too. With the app quit, Finder asks only when it feels like it.
- The sidebar's icon is a symbol in the extension (`Files/Assets.xcassets/hushos.mark.symbolset`), named by `CFBundleSymbolName`. A symbol is one outline: overlapping shapes cut each other. It needs its small, medium and large drawings: Finder takes the large one, and a missing one isn't made from another. Their heights are those of Apple's `house`.

## Not there yet

- Adding, changing or deleting from Finder
- A kind of its own at the server, which knows web, ios and android: a Mac describes itself as `ios`, named "Mac", and without a signing key, so it is never offered to approve a sign-in. Its requests say `macos/<version>`.
- A passkey or another device as the second step: codes, backup codes and the phrase are
- Making an account, recovering one, families' folders, kept files, opening at login, updates
- Tests of its own: what it does is the kit's, whose suite runs on a Mac
