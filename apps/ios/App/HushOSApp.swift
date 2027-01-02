import UIKit
import HushOSKit
import SwiftUI

@main
struct HushOSApp: App {
    /* Before anything is made in the group's folder: properties are made in this order. */
    private let newInstallation: Void = NewInstallation.note()
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @Environment(\.scenePhase) private var scenePhase
    @State private var model = AppModel()

    init() {
        // Keys of an app lock that was turned off, or never came to be on: before anything stores the pair that would name one.
        LockKeychain.sweep()
        // Decrypted copies and the lists naming them stay out of backups; a restore can drop the mark, so set it again.
        Unbacked.apply()
        ShareHandoff.sweepStaging()
        ShareWaiting.sweep()
        // A recovery kit left behind, and decrypted copies.
        TemporaryCopies.sweep(launched: true)
        // What waited for the unlock goes on.
        AppLock.shared.onChange { [model] state in
            if state == .open { Task { @MainActor in await BackgroundTransfers.shared.look() } }
            // Shared meanwhile, over a drive that was only covered: its screens are the same ones, and don't ask again.
            if state == .open { Task { @MainActor in await model.driveStore?.takeShared() } }
            if state == .off { Task { await FilesDomain.lockOff() } }
        }
        // Before launch finishes, or iOS will not run it.
        BackgroundTransfers.registerTask()
        FamilyWalkTasks.register()
        // Before launch finishes, so a tap on a transfers notification that launched the app arrives.
        TransferNotices.shared.start()
        // Before iOS hands over what it sent for a photo backup.
        PhotoBackup.start()
        // Relay handles a sign-out or a replaced token left to delete, until the relay confirms.
        PhonePush.shared.started()
        Theme.configureAppearance()
        AppearanceWindows.follow()
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(model)
                .tint(Alpine.primary)
        }
        .onChange(of: scenePhase) { _, phase in
            // Leaving the screen with something still unsealed: ask iOS for time with a network to start it.
            if phase == .background { BackgroundTransfers.shared.scheduleIfWaiting() }
            if phase == .active {
                Task {
                    // A sign-in from the Files sheet while the app was away: show that account, not the last one.
                    await model.checkAccount()
                    // Back on screen, signed in: notices no push showed (the start's own catch-up runs from signedIn). No transfer waits for them.
                    if model.state == .signedIn { Task { await PhonePush.shared.catchUp() } }
                    await BackgroundTransfers.shared.look()
                }
            }
        }
    }
}

/* The gate: a session shows the drive, none shows sign-in, a deleted account says so. */
struct RootView: View {
    @Environment(AppModel.self) private var model
    /*
     * The window is appearing and began to with nothing to show yet: what comes before it has finished waits for that. Tabs put
     * up in between lost their top safe area at the first page pushed, and the page's title was drawn before the page had its
     * stack's environment ("On this phone" crashed). A stored session is decided before the window begins to appear
     * (`AppModel.start`) and its tabs go up with it, waiting for nothing.
     */
    @State private var appearing = false

    var body: some View {
        Group {
            switch appearing ? .checking : model.state {
            case .checking:
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity).background(Alpine.ground)
            case .signedOut:
                SignInView()
            case .locked:
                // Beneath the lock screen (LockWindow), or in its place.
                if model.byPassword { SignInView() } else { Alpine.ground.ignoresSafeArea() }
            case .signedIn:
                // A new account's words (or a recovery's) this phone made come first, until they are checked.
                // Keyed by account: another account's sign-in (from Files) gets a new store, never the last one's rows and
                // places, however SwiftUI groups the changes on the way there. The same account's new session is adopted.
                if model.wordsWaiting { FirstKitView() } else { MainView().id(model.shownOwner) }
            case .deleted:
                AccountDeletedView()
            }
        }
        // Not over within viewDidAppear, which UIKit calls from the middle of it: once that call has returned.
        .onAppearing { appearing = model.state == .checking } finished: { DispatchQueue.main.async { appearing = false } }
        // A window that never says so gets its screens too. Long enough for a slow phone: too soon is the fault itself.
        .task {
            try? await Task.sleep(for: .seconds(5))
            appearing = false
        }
        .task {
            #if DEBUG
            // scripts/site-phone-shots.sh launches with -HushOSOpenLink <url>: a link from simctl openurl
            // makes iOS ask "Open in HushOS?" first, and that alert lands in the picture.
            if let link = UserDefaults.standard.string(forKey: "HushOSOpenLink").flatMap(URL.init(string:)) { model.open(link) }
            #endif
            await model.start()
        }
        .fullScreenCover(isPresented: Binding(get: { model.recovering }, set: { if !$0 { model.recoveryDone() } })) { RecoveryView(run: model.recoveryRun).id(model.recoveryRun) }
        .fullScreenCover(isPresented: Binding(get: { model.signingUp }, set: { if !$0 { model.signupDone() } })) { SignupView() }
        // hushos:// links, and https links when the system hands them over as a URL.
        .onOpenURL { url in model.open(url) }
        // Universal links: https://<server>/s/…, /join, /recover/complete, /app, /app/drive…, /app/shared…, /app/trash….
        .onContinueUserActivity(NSUserActivityTypeBrowsingWeb) { activity in
            if let url = activity.webpageURL { model.open(url) }
        }
        // Notices go in their own window, above any sheet that is open.
        .onAppear { NoticeWindow.install(); LockWindow.install(model) }
        .onChange(of: model.state) { LockWindow.look() }
        #if DEBUG
        // -HushOSForceRegular: iPhone Duo's inner display size and traits on any simulator (InnerDisplayHarness).
        .background { if InnerDisplayHarness.enabled { InnerDisplayHarnessHook() } }
        #endif
    }
}

/* What the person sees after deleting their account, in the web's words, instead of dropping silently to sign-in. */
struct AccountDeletedView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        VStack(alignment: .leading, spacing: Alpine.Space.s3) {
            Spacer()
            Text("Your account is deleted").font(Theme.Text.titleLarge).foregroundStyle(Alpine.ink).accessibilityAddTraits(.isHeader)
            Text("Your account and your own files, shares and links are gone.")
                .font(.body).foregroundStyle(Alpine.inkMuted)
            Spacer()
            Button { model.leaveDeleted() } label: { Text("Done").frame(maxWidth: .infinity) }
                .buttonStyle(PrimaryCapsuleStyle())
        }
        .padding(.horizontal, Alpine.Space.s8).padding(.bottom, Alpine.Space.s8)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .background(Alpine.ground)
    }
}

/* What SwiftUI has no hook for: iOS relaunching the app to hand over background transfer events, and quick actions. */
final class AppDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication, configurationForConnecting session: UISceneSession, options: UIScene.ConnectionOptions)
        -> UISceneConfiguration {
        let configuration = UISceneConfiguration(name: nil, sessionRole: session.role)
        configuration.delegateClass = SceneDelegate.self
        return configuration
    }

    /*
     * No third-party keyboards anywhere in the app: one with full access can send what is typed
     * (passwords, the recovery phrase, link passwords, names) wherever it likes. Secure fields get
     * the system keyboard regardless; this covers every other field. The extensions have no such
     * switch, so their only free-text field, the Files sign-in's password, stays secure entry.
     */
    func application(_ application: UIApplication, shouldAllowExtensionPointIdentifier extensionPointIdentifier: UIApplication.ExtensionPointIdentifier) -> Bool {
        extensionPointIdentifier != .keyboard
    }

    /* The APNs token for notifications on this iPhone (PhonePush), new or the same as before. */
    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        MainActor.assumeIsolated { PhonePush.shared.received(deviceToken) }
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        MainActor.assumeIsolated { PhonePush.shared.failed(error) }
    }

    func application(_ application: UIApplication, handleEventsForBackgroundURLSession identifier: String, completionHandler: @escaping () -> Void) {
        if identifier == PhotoCarrier.sessionIdentifier { return PhotoCarrier.woke { DispatchQueue.main.async(execute: completionHandler) } }
        guard identifier == BackgroundTransfers.sessionIdentifier || identifier == ShareHandoff.sessionIdentifier else { return completionHandler() }
        MainActor.assumeIsolated {
            // Touching the shared instance reconnects the app's session (Save to HushOS's on request); the relay then receives the events.
            BackgroundTransfers.shared.eventsHandled[identifier] = completionHandler
            if identifier == ShareHandoff.sessionIdentifier { BackgroundTransfers.shared.connectShare() }
        }
    }
}
