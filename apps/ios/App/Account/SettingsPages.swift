import HushOSKit
import SwiftUI
import UIKit

/*
 * Settings' own pages (DESIGN.md, Settings): Profile, Sign-in and security, Notifications,
 * Advanced and About. Plan and storage is beside the first page (AccountView.swift), Devices and
 * Two-step sign-in have files of their own. Every page is a value on Settings' path, so a link
 * can open one and Back always leads to Settings.
 */
enum SettingsRoute: Hashable {
    case profile, plan, trash, security, twoStep, appLock, devices, notifications, appearance, advanced, server, invite, about, photos
    /* Two-step sign-in's own pages: a way, one passkey of several, the backup codes, the recent activity. */
    case twoStepWay(StepKind), twoStepKey(String), backupCodes, twoStepActivity
}

/* What the phone's own settings are called here, now that HushOS has a Settings of its own. */
@MainActor
enum PhoneSettings {
    static var name: String { UIDevice.current.userInterfaceIdiom == .pad ? "iPad Settings" : "iPhone Settings" }
    static var open: String { "Open \(name)" }
}

/*
 * A settings row: what it is, what it is now, and an arrow when it opens something. A link's arrow is the
 * list's own; `end` draws the same one for a row that opens a sheet or a prompt. Where the two don't fit on
 * one line (a long email, a large text size) the value goes under the title, whole.
 */
struct SettingsRow: View {
    enum End { case none, opens, web }

    var symbol: String?
    let title: String
    var value: String?
    var valueColour = Alpine.inkMuted
    /* A second line, for what can't wait behind the row: a payment overdue, a lapsed plan. */
    var note: String?
    var noteColour = Alpine.inkMuted
    var titleColour: Color?
    var end = End.none
    var danger = false

    var body: some View {
        HStack(spacing: Alpine.Space.s3) {
            if let symbol { SettingsGlyph(symbol: symbol, danger: danger) }
            VStack(alignment: .leading, spacing: 2) {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 0) {
                        heading.lineLimit(1)
                        Spacer(minLength: Alpine.Space.s3)
                        if let value { Text(value).foregroundStyle(valueColour).lineLimit(1) }
                    }
                    VStack(alignment: .leading, spacing: 2) {
                        heading
                        if let value { Text(value).foregroundStyle(valueColour) }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                if let note { Text(note).font(Theme.Text.footnote).foregroundStyle(noteColour) }
            }
            switch end {
            case .none: EmptyView()
            case .opens: SettingsArrow(symbol: "chevron.right")
            case .web: SettingsArrow(symbol: "arrow.up.right")
            }
        }
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    private var heading: some View { Text(title).foregroundStyle(titleColour ?? (danger ? Alpine.danger : Alpine.ink)) }
}

/* The arrow a list draws beside a link, for the rows that are buttons: one colour in one card. */
struct SettingsArrow: View {
    let symbol: String

    var body: some View {
        Image(systemName: symbol).font(.footnote.weight(.semibold)).foregroundStyle(Color(uiColor: .tertiaryLabel))
            // The list's own arrow stands this far in from the row's end.
            .padding(.trailing, 2).accessibilityHidden(true)
    }
}

/* MARK: Profile */

/* Who you are, to HushOS: the name, the email, the account ID support may ask for, and deleting the account, last. */
struct ProfileView: View {
    @Environment(AppModel.self) private var model
    @Environment(DriveStore.self) private var store
    @Environment(\.dynamicTypeSize) private var size
    @State private var deleting = false
    private var name: String { model.user.map { $0.name.isEmpty ? "None" : $0.name } ?? "None" }

    var body: some View {
        List {
            Section {
                Button { editName() } label: { SettingsRow(title: "Name", value: name, end: .opens) }.alpineRow()
                if let email = model.user?.email, !email.isEmpty { SettingsRow(title: "Email", value: Self.unbroken(email)).accessibilityLabel("Email, \(email)").alpineRow() }
                if let id = model.user?.id { accountID(id).alpineRow() }
            }
            Section {
                Button("Delete account", role: .destructive) { deleting = true }.foregroundStyle(Alpine.danger).alpineRow()
            }
        }
        .listStyle(.insetGrouped)
        .alpineGrouped()
        .navigationTitle("Profile")
        .screenChrome(title: "Profile")
        .sheet(isPresented: $deleting) { DeleteAccountSheet().environment(store).environment(model) }
    }

    /* A long address may break at any character, so iOS never adds a hyphen that isn't in it. */
    private static func unbroken(_ email: String) -> String { email.map(String.init).joined(separator: "\u{200B}") }

    private func accountID(_ id: String) -> some View {
        let layout = size.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: Alpine.Space.s1)) : AnyLayout(HStackLayout(spacing: Alpine.Space.s3))
        return layout {
            Text("Account ID").foregroundStyle(Alpine.ink).fixedSize(horizontal: !size.isAccessibilitySize, vertical: false)
            if !size.isAccessibilitySize { Spacer(minLength: 0) }
            Text(id).font(.footnote.monospaced()).foregroundStyle(Alpine.inkMuted).lineLimit(1).truncationMode(.middle)
            Button("Copy") {
                // This phone only, and gone in two minutes: not Universal Clipboard, not every app that reads the board later.
                UIPasteboard.general.setItems([["public.utf8-plain-text": id]], options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(120)])
                store.notify("Account ID copied")
            }
            .font(Theme.Text.callout.weight(.semibold)).foregroundStyle(Alpine.primary).buttonStyle(.borderless)
            .accessibilityLabel("Copy account ID")
        }
    }

    private func editName() {
        TextPrompt.present(
            title: "Your name", message: nil, text: model.user?.name ?? "", placeholder: "Name", action: "Save", selectStem: false,
            validate: { $0.trimmingCharacters(in: .whitespaces).isEmpty ? "Enter a name." : nil }
        ) { name in
            Task {
                do {
                    model.setUser(try await Auth.updateName(name))
                    store.notify("Name saved")
                } catch {
                    if let words = ErrorWords.say(error) { store.notify(words) }
                }
            }
        }
    }
}

/* MARK: Sign-in and security */

struct SecurityView: View {
    @Environment(DriveStore.self) private var store
    @State private var changingPassword = false
    @State private var showingPhrase = false
    @State private var locks = false

    var body: some View {
        List {
            Section {
                Button { changingPassword = true } label: { SettingsRow(title: "Password", value: "Change", end: .opens) }.alpineRow()
                Button { showingPhrase = true } label: { SettingsRow(title: "Recovery phrase", value: "24 words", end: .opens) }.alpineRow()
                // Where this server offers it: nothing shows on one that has two-step off, or before it has answered.
                if let twoStep = store.accountTwoStep {
                    NavigationLink(value: SettingsRoute.twoStep) { SettingsRow(title: "Two-step sign-in", value: twoStep.on ? "On" : "Off") }.alpineRow()
                }
                NavigationLink(value: SettingsRoute.appLock) { SettingsRow(title: "App lock", value: locks ? "On" : "Off") }.alpineRow()
            }
        }
        .listStyle(.insetGrouped)
        .alpineGrouped()
        .navigationTitle("Sign-in and security")
        .screenChrome(title: "Sign-in and security")
        .onAppear { locks = AppLock.shared.isOn }
        .sheet(isPresented: $changingPassword) { ChangePasswordSheet().environment(store) }
        .sheet(isPresented: $showingPhrase) { RecoveryPhraseSheet().environment(store) }
    }
}

/* MARK: Notifications */

/* Whether this phone gets them, then the two kinds a person can turn off, which mean nothing here while it doesn't. */
struct NotificationsView: View {
    let model: NotificationSettings

    var body: some View {
        List {
            if let toggles = model.toggles {
                Section {
                    toggle("Notifications", Binding(get: { model.phone }, set: { on in Task { await model.setPhone(on) } })).disabled(model.busy)
                } footer: {
                    if !model.phone { problem }
                }
                if model.phone {
                    Section {
                        toggle("Shared with you", Binding(get: { toggles.shared }, set: { on in Task { await model.set(\.shared, on) } }))
                        toggle("Family invitations and requests", Binding(get: { toggles.family }, set: { on in Task { await model.set(\.family, on) } }))
                    } footer: {
                        problem
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .alpineGrouped()
        .animation(.default, value: model.phone)
        .navigationTitle("Notifications")
        .screenChrome(title: "Notifications")
    }

    @ViewBuilder private var problem: some View {
        if let words = model.problem { Text(words).foregroundStyle(Alpine.danger) }
    }

    /* A switch says what it is for in its label, and has no line beneath. */
    private func toggle(_ title: String, _ on: Binding<Bool>) -> some View {
        Toggle(isOn: on) { Text(title).foregroundStyle(Alpine.ink) }.tint(Alpine.primaryFill).alpineRow()
    }
}

/* A page that couldn't be read, or read again: what is said of it, and the way to try. */
struct NotRead: View {
    let words: String
    var colour = Alpine.ink
    let again: () async -> Void
    @State private var trying = false

    var body: some View {
        Section {
            Text(words).foregroundStyle(colour).alpineRow()
            Button("Try again") {
                trying = true
                Task { await again(); trying = false }
            }
            .foregroundStyle(trying ? Alpine.inkMuted : Alpine.primary).disabled(trying).alpineRow()
        }
    }
}

/* MARK: Appearance */

extension Appearance {
    /* Light, Dark, or as this device is. */
    @MainActor var words: String {
        switch self {
        case .light: "Light"
        case .dark: "Dark"
        case .phone: UIDevice.current.userInterfaceIdiom == .pad ? "Same as this iPad" : "Same as this phone"
        }
    }
}

/*
 * Every window of the app follows the choice: a sheet, an alert, the notices' own window and the one over the app switcher.
 * Set on the windows and not through SwiftUI, whose preferred scheme stops at the view that asks. A window takes it as it
 * is shown, before it is drawn.
 */
@MainActor
enum AppearanceWindows {
    private static var observer: NSObjectProtocol?

    static func follow() {
        guard observer == nil else { return }
        observer = NotificationCenter.default.addObserver(forName: UIWindow.didBecomeVisibleNotification, object: nil, queue: nil) { note in
            guard let window = note.object as? UIWindow else { return }
            MainActor.assumeIsolated { window.overrideUserInterfaceStyle = Appearance.current.style }
        }
    }

    static func choose(_ appearance: Appearance) {
        Appearance.current = appearance
        for case let scene as UIWindowScene in UIApplication.shared.connectedScenes {
            for window in scene.windows { window.overrideUserInterfaceStyle = appearance.style }
        }
    }
}

/* Light, Dark, or as this phone is. For this phone only: another device has its own. */
struct AppearanceView: View {
    @Binding var chosen: Appearance

    var body: some View {
        List {
            Picker("Appearance", selection: $chosen) {
                ForEach(Appearance.allCases, id: \.self) { Text($0.words).foregroundStyle(Alpine.ink) }
            }
            .pickerStyle(.inline).labelsHidden().alpineRow()
        }
        .listStyle(.insetGrouped)
        .alpineGrouped()
        .onChange(of: chosen) { AppearanceWindows.choose(chosen) }
        .navigationTitle("Appearance")
        .screenChrome(title: "Appearance")
    }
}

/* MARK: Advanced */

/* The rare, heavy things: the keys, what the phone lets HushOS do while you're away, and the server. */
struct AdvancedView: View {
    @Environment(AppModel.self) private var model
    @Environment(DriveStore.self) private var store
    @State private var replacing = false
    @State private var rotating = false

    var body: some View {
        List {
            Section {
                Button { replacing = true } label: { SettingsRow(title: "Sharing keys", value: "Replace", end: .opens) }.alpineRow()
                Button { rotating = true } label: { SettingsRow(title: "Account key", value: "Rotate", end: .opens) }.alpineRow()
            } header: {
                SectionTitle("Keys")
            }
            BackgroundAccessSection()
            Section {
                // The server this account signed in to; changed from sign-in, shown here read-only.
                NavigationLink(value: SettingsRoute.server) {
                    SettingsRow(title: "Address", value: model.origin.components(separatedBy: "://").last ?? model.origin)
                }
                .alpineRow()
            } header: {
                SectionTitle("Server")
            }
        }
        .listStyle(.insetGrouped)
        .alpineGrouped()
        .listSectionSpacing(Alpine.Space.s4)
        .navigationTitle("Advanced")
        .screenChrome(title: "Advanced")
        .sheet(isPresented: $replacing) { ReplaceKeysSheet().environment(store).environment(model) }
        .sheet(isPresented: $rotating) { ResetKeysSheet().environment(store).environment(model) }
    }
}

/* MARK: About */

struct AboutView: View {
    @Environment(AppModel.self) private var model

    static var version: String { Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "" }

    var body: some View {
        List {
            Section {
                SettingsRow(title: "Version", value: Self.version).alpineRow()
                // The signed-in server's own pages (hushos.com's by default), as the stores require.
                Button { PolicyLinks.open(Auth.privacyURL(origin: model.origin)) } label: { SettingsRow(title: "Privacy policy", end: .web) }.alpineRow()
                Button { PolicyLinks.open(Auth.termsURL(origin: model.origin)) } label: { SettingsRow(title: "Terms", end: .web) }.alpineRow()
            }
        }
        .listStyle(.insetGrouped)
        .alpineGrouped()
        .navigationTitle("About HushOS")
        .screenChrome(title: "About HushOS")
    }
}
