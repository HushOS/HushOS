# Pre-submission checklist

The list for the **first** submission to both stores, which is done: the Android app is live since October 2026 and the iPhone app since 1.0. It stays as a reference for a new app or a second account. Items left unticked are ones still open on production, not blockers for a release.

For every later release the steps are in [README.md](README.md), "Each release". The first is easy to miss: **write What's New in [whats-new.txt](whats-new.txt), with the new version as its first line, before the release pull request is merged.** TestFlight, the App Store and Google Play take their text from it.

One list for both stores. Tick everything before pressing Submit (Apple) or Send changes for review (Google). Items marked **blocker** will get the upload refused or the review rejected; they were found in the code on 2026-10-05.

## Owner decisions (nobody else can make these)

- [ ] **Public business address and phone.** Apple's Support URL must show "legal address, email address, telephone number"; Apple's EU trader status and Google's organization profile publish an address and phone too. The support page reads them from `OPERATOR_ADDRESS` and `OPERATOR_PHONE` on the production server. Is it a real office, a virtual office, or the registered agent (Corporation Service Company, Wilmington)? A registered agent's address is usually not acceptable as a business address. Ask counsel.
- [x] **iPhone only.** Decided 2026-11-05: `TARGETED_DEVICE_FAMILY: '1'` in `apps/ios/project.yml`, so no iPad screenshots. iPad can be added in a later release; it's dropping it after a universal release that Apple refuses.
- [x] **Export compliance.** Declared 2026-11-05 (standard algorithms, no France); on 2026-11-07 App Store Connect's result said to set `ITSAppUsesNonExemptEncryption = false`, which the app does from the release after 1.1.1 (apple.md, section 8). France is decided (2026-11-05): left out of the first release, so no French encryption declaration is needed yet.
- [x] **Privacy answers.** Decided 2026-11-05: encrypted photos and files are not collected, as Proton Drive's label also treats them; account data the server can read is declared as collected and linked (privacy-answers.md).
- [x] **Version.** `1.0.0`, shipped: the first release pull request proposes it (CONTRIBUTING.md, Releasing). Build numbers are the commit count on main.
- [x] **App Store name.** `HushOS: Encrypted Cloud Drive`.

## App changes before the first submission

The blockers were fixed on 2026-10-05; the boxes stay for a last look on the release build.

- [x] **Blocker, both stores: a privacy policy link inside the app.** Apple 5.1.1(i) and Google's privacy policy rule. "Privacy policy" and "Terms" are in Settings > About HushOS and on the sign-in screen on both apps. They open the pages with `?app=1`, which shows only the logo: no menu, no "Start free", no footer, and links only between the privacy, terms, support and security pages, so pricing can't be reached from the app.
- [x] **Blocker, both stores: no purchase links.** Remove "Manage on the web" / "Update card on the web" and the "Get more room" option that open `/app/billing`. iOS: remove the "Plans are chosen and paid for on the web" footer too. Android: the sentence may stay as plain text. Exact places: store-listing.md, "What the apps and the listings must and must not say about plans".
- [x] **Blocker, Apple: `PrivacyInfo.xcprivacy` in the app and all four extensions.** UserDefaults and file-timestamp APIs are used and undeclared; Apple refuses such uploads. Contents and reasons: privacy-answers.md.
- [x] **Recommended, Android: no cleartext in release.** The release network security config allows no cleartext; only the debug build (`src/debug`) allows http, for the dev server.
- [ ] **Recommended, Android: data-sync foreground service.** Either record the declaration video (google.md, section 3.2) or move transfers to user-initiated data transfer jobs, which Google recommends for user-started transfers.
- [x] **Sign-up in the app, both stores** (shipped in 1.2). "New to HushOS? Create an account" on the sign-in screen runs the whole sign-up in the app (email, the emailed link, name and password, the recovery kit and its three-word check) with no plans, prices or codes on the way. On the release build: make a throwaway account on hushos.com through the app, tap the emailed link on the phone (it opens the app), save the kit, land on the empty drive, then delete the account in the app. Both stores' account-deletion rules apply in full now; deletion is in the app and at `https://hushos.com/support#delete-account`.
- [ ] **Check on a device: saving a photo from "Send a copy".** iOS asks for `NSPhotoLibraryAddUsageDescription` when someone picks Save Image in the share sheet; the string is now set. Tap Save Image once on a phone to see the prompt.

## Web and accounts

- [ ] **Blocker, Apple: the support page shows the address and phone.** `https://hushos.com/support` exists; it shows `HELP_CONTACT` (or `OPERATOR_CONTACT`), `OPERATOR_NAME`, `OPERATOR_JURISDICTION`, `OPERATOR_ADDRESS` and `OPERATOR_PHONE`. Set the last two on production (the address takes `\n` between lines) and check the page's "Who runs HushOS" section shows them.
- [ ] **Support email is live.** `hello@hushos.com` (a Google Workspace alias). Send a test from an outside account; both stores show it.
- [ ] **Privacy and terms pages are live.** `https://hushos.com/privacy` and `/terms` answer 200 (they did on 2026-10-05).
- [x] **Recommended: the privacy policy covers the apps.** Section 4 describes only browser storage. Add the apps: the session and remembered device in the keychain or Android Keystore, the local file mirror and kept files, the camera used only on the phone for Take photo and the recovery-kit scan, local notifications only.
- [x] **Google: an account-deletion URL.** `https://hushos.com/support#delete-account` names HushOS, gives the web and app steps, says what is deleted, and gives the contact email for anyone who can't sign in.
- [ ] **Review demo accounts on production.** `appreview@hushos.com` with sample folders, photos, a shared folder and a link; `appreview-delete@hushos.com` for the deletion test. Signed in once on each app from a real phone. Passwords are in the review notes and in App access. apple.md, section 9.
- [x] **`APPLE_APP_IDS=<TEAMID>.com.hushos.app` on production.** `https://hushos.com/.well-known/apple-app-site-association` returns JSON naming it.
- [x] **`ANDROID_APP_CERT_SHA256=<Play app signing SHA-256>,<upload SHA-256>` on production.** `https://hushos.com/.well-known/assetlinks.json` returns JSON with both.

## Builds

- [ ] **Versions match on both platforms.** Both builds come from the release tag: the version is package.json's (`bun run check:versions` holds `MARKETING_VERSION` in `apps/ios/project.yml` and `versionName` in `apps/android/app/build.gradle.kts` to it) and the build number is `scripts/build-number.sh`'s, so the two stores see the same pair. Each upload has a build number above the last.
- [ ] **iOS release build** made by `bun run ios:archive`, uploaded, processed, no "Missing Compliance".
- [ ] **The iOS archive has no `fileprovider.testing-mode` entitlement** (archive.sh checks) and keeps `applinks:hushos.com` / `webcredentials:hushos.com` (`HUSHOS_LINK_HOST`).
- [ ] **Android bundle** made by `bun run android:bundle`, signed with the upload key (the script refuses the debug key), `targetSdk 36`.
- [ ] **Android release talks to `https://hushos.com`.** Built without `-PdefaultOrigin`.

## On real phones (the TestFlight build and the internal-test build)

Deep links have only been tried on the simulator and emulator, with `hushos://` links and (2026-11-03) an invitation link handed to each app unverified: Android's chooser lists HushOS for `/join` and lands in the invitation sheet; iOS lands there through `-HushOSOpenLink`. Verified https app links have never been tested: they need the real domain serving both files and the real signing.

- [ ] Fresh install, sign in to the review account: Home, Files, Shared and Settings load; no "server address" capsule (it shows only for a non-default server).
- [ ] **Real-domain invitation, both phones.** Invite the review account from a web account; tap the mailed `https://hushos.com/join#invite=…` in Mail or Gmail: it opens HushOS on the invitation sheet (`Join <family>`), not the browser. `https://hushos.com/join/other` stays in the browser.
- [ ] **Real-domain link, iOS.** In Notes or Mail (not Safari's address bar, which never opens apps), tap `https://hushos.com/s/<token>#<secret>` for a link made on the web: it opens HushOS, not Safari. Tap `https://hushos.com/app/billing`: it stays in Safari. If links open Safari, long-press one and check "Open in HushOS" is offered. Then check `https://app-site-association.cdn-apple.com/a/v1/hushos.com` shows the Team ID (the CDN may take up to 24 hours).
- [ ] **Real-domain link, Android.** `adb shell pm get-app-links com.hushos.app` says `hushos.com: verified`; tapping the same share link in Gmail or Messages opens HushOS; `/app/billing` stays in the browser.
- [ ] **The recovery email link** (`https://hushos.com/recover/complete#verify=…`) opens the app's recovery on both.
- [ ] **iOS Files:** Files > Browse > ... > Edit > HushOS on; browse a folder; open a file.
- [ ] **Android Files:** HushOS is listed as a location in Files and in a document picker.
- [ ] **Save to HushOS** from Photos (iOS) and Gallery or Files (Android).
- [ ] **A 100 MB upload** with the app sent to the background finishes. Notifications are asked for at a sensible moment, not at launch.
- [ ] **The Live Activity on iOS** is legible in the Dynamic Island and on the Lock Screen. It was only ever checked in the simulator, where it wasn't.
- [ ] **Plan screen and storage-full sheet** show no link to buy (after the app changes above).
- [ ] **Delete account** on the second review account, then sign out and in again with the first.
- [ ] **Sign out:** "Files kept on this phone are removed" appears when files are kept, and they are.

## Store pages

- [ ] **Screenshots:** iOS 6.9-inch 1320×2868 (iPhone only, so no iPad set); Android 1080×1920. Eight each, captioned, in the same order (store-listing.md), light mode, clean status bar, the demo account only. Neither set has an Account shot, since it shows the plan and storage.
- [ ] **Google graphics:** icon 512×512, feature graphic 1024×500 (`docs/release/assets/`).
- [ ] **Copy pasted from store-listing.md;** no price, plan or "upgrade" wording anywhere.
- [ ] **Apple:** App Privacy published; age rating answered; content rights answered; Pricing free; availability (France per the export decision); "available on Mac" unticked; review notes and both demo accounts filled in; manual release.
- [ ] **Google:** every App content item green; Data safety submitted; App access instructions; content rating; target audience 18+; store settings with email and website; countries chosen.
- [ ] **Encryption answer** recorded the same way everywhere: `ITSAppUsesNonExemptEncryption` in the build matches what counsel said.
