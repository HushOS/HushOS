# Releasing the HushOS apps

Both apps are live: the Android app on Google Play since October 2026, and the iPhone app on the App Store since 1.0 (November 2026).

- **Each release** follows the steps below.
- **The first submission** (enrolment, the app records, review) is done. apple.md, google.md and checklist.md keep it as a reference, for a new app or a second account.

## Each release

1. **Write What's New** in [whats-new.txt](whats-new.txt), before the release pull request is merged and in a pull request of its own (release-please rewrites its own branch). TestFlight (What to Test), the App Store and Google Play all show this text:
    - the first line is the version the release pull request names, alone, then an empty line;
    - below it, one line for each change a person would notice, in plain words that fit both phones, the most important first. Not release-please's list of commits;
    - 500 characters in all where you can: Google Play takes no more, and gets only the whole lines that fit. TestFlight and the App Store take 4,000.

    If the first line isn't this release's version (the file is still the last release's), TestFlight and Google Play say "Fixes and small improvements." and the run warns; the App Store submission stops until `-f whats-new="…"` gives a text.

2. **Check the two suites no deploy waits for** on the commit being released, `main`'s newest: the release pull request adds only the version. HushOSKit has a run for the last commit that touched it, and WebKit is started by hand:

    ```sh
    gh run list --workflow kit.yml --branch main --limit 5
    gh workflow run webkit.yml
    ```

    Both must be green, with their Mac jobs run and not skipped, and no `failed on main` issue open. If no Mac came, the same suites on your own Mac, at that commit, stand in:

    ```sh
    apps/ios/scripts/build-core.sh macos
    (cd apps/ios/Packages/HushOSKit && SWT_EXPERIMENTAL_MAXIMUM_PARALLELIZATION_WIDTH=3 swift test)
    bun run macos:build
    ```

    Then the browser suite in Playwright's WebKit, against a production build ([e2e/README.md](../../e2e/README.md#webkit)).

3. **Merge the release pull request** (`chore(main): release X.Y.Z`). release-please tags `vX.Y.Z` and publishes the GitHub release. CONTRIBUTING.md, "Releasing", has the details.
4. **Android, by workflow.** `android-release.yml` builds the bundle, puts it on internal testing with its What's New, and attaches the APK. Check it on a phone, then promote:

    ```sh
    gh workflow run android-release.yml --ref vX.Y.Z -f action=promote
    ```

5. **iPhone, by workflow.** `ios-release.yml` runs on GitHub's `xcode-27` runner: it uploads the build to App Store Connect (TestFlight) and attaches the unsigned IPA to the GitHub release. A second run then writes the build's What to Test once Apple has processed it. If a job fails for want of Xcode (a new major version the runner lacks), do that job on a Mac from the tag:

    ```sh
    git checkout vX.Y.Z
    DEVELOPMENT_TEAM=9T67GJ663Z bun run ios:archive   # uploads to App Store Connect
    bun run ios:release-ipa vX.Y.Z     # the unsigned IPA on the GitHub release
    ```

    After an upload from a Mac, or if the run for the note failed, write the note: `gh workflow run ios-release.yml --ref vX.Y.Z -f action=testflight-note`.

6. **Submit the iPhone build for review** once it has processed in TestFlight:

    ```sh
    gh workflow run ios-release.yml --ref vX.Y.Z -f action=submit
    ```

    If the previous version is still waiting for review, add `-f supersede=true`: it is withdrawn and this release takes its place, its What's New kept after this one's.

## Documents and scripts

| Document                                 | What it's for                                                                                                                                                                       |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [checklist.md](checklist.md)             | The list for the first submission, done; kept as a reference.                                                                                                                       |
| [apple.md](apple.md)                     | Apple, click by click: enrollment, signing, App Store Connect, TestFlight, review.                                                                                                  |
| [google.md](google.md)                   | Google Play, click by click: developer account, app content, internal testing, production.                                                                                          |
| [signing.md](signing.md)                 | Certificates, bundle IDs, the app group, the Android upload key, and where the Team ID and fingerprints go.                                                                         |
| [store-listing.md](store-listing.md)     | Ready-to-paste copy, the screenshot plan, and what the apps may say about plans.                                                                                                    |
| [privacy-answers.md](privacy-answers.md) | Apple App Privacy and Google Data safety answers, each with its reason from the code; the iOS privacy manifest.                                                                     |
| [google-play-ci.md](google-play-ci.md)   | The Android release workflow: each release's bundle to Google Play internal testing, promotion to production, and its one-time setup.                                               |
| [whats-new.txt](whats-new.txt)           | The next release's What's New, for TestFlight, the App Store and Google Play (`scripts/whats-new.sh` reads it).                                                                     |
| `scripts/release-wizard.sh`              | Walks you through the steps only you can do, one at a time, and checks what a Mac can check. Run it again any time.                                                                 |
| `scripts/store-screenshots.sh`           | Takes the store screenshots from the simulator and emulator, guided.                                                                                                                |
| `bun run ios:archive`                    | Archives and uploads the iPhone app (`apps/ios/scripts/archive.sh`), at package.json's version and the commit's build number.                                                       |
| `bun run android:bundle`                 | Builds the signed Android App Bundle (`apps/android/scripts/bundle-release.sh`), versioned the same way.                                                                            |
| `bun run android:release-apk vX.Y.Z`     | After the bundle: makes the tag's APK (from the bundle, if given) with the same key and version code and attaches it to the GitHub release (`apps/android/scripts/release-apk.sh`). |
| `bun run ios:release-ipa vX.Y.Z`         | Builds the tag's unsigned IPA for sideloading tools (AltStore, SideStore, iloader) and attaches it to the GitHub release (`apps/ios/scripts/release-ipa.sh`).                       |
| `bun run --cwd apps/web store:graphics`  | Remakes the Play icon and feature graphic in `assets/`.                                                                                                                             |
