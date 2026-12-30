import HushOSKit
import SwiftUI

/*
 * HushOS on a Mac: HushOS in Finder, and the few things Finder can't do (sign in, see the account,
 * sign out). Files are opened in Finder, and everything else is on the web for now
 * (docs/client-design.md, section 7).
 */
@main
struct HushOSApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @State private var model = MacModel()

    init() {
        Unbacked.apply()
        TemporaryCopies.sweep()
    }

    var body: some Scene {
        Window("HushOS", id: "main") {
            RootView()
                .environment(model)
        }
        .windowResizability(.contentSize)
        // Opened by the menu bar item as the app starts, unless the Mac opened it at login.
        .defaultLaunchBehavior(.suppressed)
        .commands {
            CommandGroup(replacing: .newItem) {}
        }

        // In the menu bar while the app runs: Finder asks for nothing new by itself, and this is what tells it to look.
        MenuBarExtra {
            MenuBarItems().environment(model)
        } label: {
            MenuBarMark().environment(model)
        }
    }
}

/* The one view that is there whenever the app is: it starts the session, and opens the window when a person opened the app. */
private struct MenuBarMark: View {
    @Environment(MacModel.self) private var model
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        Image("MenuMark").accessibilityLabel("HushOS").task {
            if !AppDelegate.atLogin { openWindow(id: "main") }
            await model.start()
        }
    }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    private(set) static var atLogin = false

    func applicationWillFinishLaunching(_ notification: Notification) {
        let event = NSAppleEventManager.shared().currentAppleEvent
        Self.atLogin = event?.eventID == kAEOpenApplication && event?.paramDescriptor(forKeyword: keyAEPropData)?.enumCodeValue == keyAELaunchedAsLogInItem
    }

    /* Closing the window leaves HushOS in the menu bar and in Finder. */
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
}

struct RootView: View {
    @Environment(MacModel.self) private var model

    var body: some View {
        Group {
            switch model.state {
            case .checking: ProgressView().controlSize(.small).frame(maxWidth: .infinity).padding(80)
            case .signedOut:
                if let pending = model.pendingStep {
                    StepView(pending: pending).id(pending.challenge.token)
                } else {
                    SignInView()
                }
            case .signedIn: AccountView()
            }
        }
        .frame(width: 460)
    }
}

private struct MenuBarItems: View {
    @Environment(MacModel.self) private var model
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        if model.state == .signedIn {
            Button("Open in Finder") { Task { await model.openInFinder() } }
            Button("Open on the web") { model.openWeb("/app") }
            Divider()
        }
        Button(model.state == .signedIn ? "Account" : "Sign in") {
            model.here.pressed()
            openWindow(id: "main")
            NSApp.activate()
        }
        Divider()
        Button("Quit HushOS") { NSApp.terminate(nil) }
    }
}
