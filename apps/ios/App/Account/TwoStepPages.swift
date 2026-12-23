import HushOSKit
import SwiftUI

/*
 * Settings › Two-step sign-in (DESIGN.md, Settings), as the web has it. Off: the ways to turn it on, each with what it
 * takes. On: a row for each way with what it is now, and a page behind it where it is renamed, asked first, replaced and
 * removed; the backup codes and the recent activity are pages of their own. The sheets these open are in TwoStep.swift.
 */

/* What the pages read and change, held by Settings so they all show the same. */
@Observable
@MainActor
final class TwoStepSettings {
    /* Nil inside: this server has two-step off. */
    private var read = PageRead<TwoStepStatus?>()
    private(set) var events: [SecurityEvent] = []
    /* Whether this iPhone can use a passkey or security key for the server it is signed in to: read with the settings. */
    private(set) var passkeys = false
    /* Whether this iPhone holds the account's device key: it asks another device with it. */
    private(set) var ownKey = false
    /* Which way is asked first is being changed: one change at a time. */
    private(set) var moving = false
    /* The sheet that is open. */
    var open: Open?

    enum Open: Identifiable {
        case app(AuthenticatorSheet.Mode)
        case key(first: Bool)
        case device(first: Bool)
        case rename(TwoStepStatus.Method)
        case remove(TwoStepStatus.Method, last: Bool)
        case codes

        var id: String {
            switch self {
            case .app(let mode): "app-\(mode.rawValue)"
            case .key: "key"
            case .device: "device"
            case .rename(let method): "rename-\(method.id)"
            case .remove(let method, _): "remove-\(method.id)"
            case .codes: "codes"
            }
        }
    }

    /* As last read, for a page to know whether its way is still there. What a page offers is `current`. */
    var status: TwoStepStatus? { read.value ?? nil }
    /* What the account has now, for every page to show: nothing while it is being read after a change, or couldn't be read (`TwoStepUnread` says so). */
    var current: TwoStepStatus? { read.current ?? nil }
    var problem: String { read.problem ?? "" }
    var reading: Bool { read.reading }

    func load(_ store: DriveStore) async { await answer(read.ask(), store) }

    /* A sheet is done, or may have changed something: what it says, once, and the settings read again. `ways`: which ways there are may be what changed. */
    func finish(_ said: String, _ store: DriveStore, ways: Bool = true) {
        if !said.isEmpty { store.notify(said) }
        let question = read.ask(changed: ways)
        Task { await answer(question, store) }
    }

    /* The session these were read in was replaced: nothing of that account's stays, and what stands in this one is read. */
    func replaced(_ store: DriveStore) {
        (events, open) = ([], nil)
        if status != nil { finish("", store) }
    }

    /* In a task of its own: a page that goes, or a pull that ends, never takes the question along that every page waits for. */
    private func answer(_ question: Int, _ store: DriveStore) async {
        await Task {
            do {
                let next = try await TwoStep.status()
                guard read.answer(next, to: question) else { return }
                passkeys = Passkeys.usableNow
                ownKey = DeviceApprovals.ownKey != nil
                // The log is beside the settings, never instead of them: a failure there leaves it out.
                if next != nil, let log = try? await TwoStep.securityEvents(), read.decides(question) { events = log }
            } catch {
                // An ended session is said as everywhere (the signed-out alert), not swallowed here.
                if endsSession(error) { store.report(error); return }
                if let words = ErrorWords.say(error, otherwise: "Two-step sign-in couldn’t be loaded.") { read.fail(words, to: question) }
            }
        }.value
    }

    /* Which kind is asked for first: it changes only an order, so no password and no step. */
    func askFirst(_ kind: StepKind, _ store: DriveStore) {
        guard !moving else { return }
        moving = true
        Task {
            do {
                try await TwoStep.makeDefault(kind)
                store.notify(kind.nowFirst)
            } catch {
                if endsSession(error) { store.report(error) } else if let words = ErrorWords.say(error) { store.notify(words, important: true) }
            }
            // The refusal, or a lost reply, may sit beside an order that changed: the settings are read again either way.
            await load(store)
            moving = false
        }
    }
}

extension View {
    /* The sheets of every two-step page, on Settings' stack: a page that goes while its sheet is up never takes it along. */
    func twoStepSheets(_ settings: TwoStepSettings, email: String, store: DriveStore) -> some View {
        sheet(item: Binding(get: { settings.open }, set: { settings.open = $0 })) { which in
            let done: (String) -> Void = { settings.finish($0, store) }
            switch which {
            case .app(let mode): AuthenticatorSheet(mode: mode, email: email, done: done)
            case .key(let first): KeySheet(first: first, email: email, done: done)
            case .device(let first): DeviceMethodSheet(first: first, approvers: settings.status?.approvers ?? [], email: email, done: done)
            case .rename(let method): RenameKeySheet(method: method, done: { settings.finish($0, store, ways: false) })
            case .remove(let method, let last): RemoveMethodSheet(method: method, last: last, done: done)
            case .codes: NewCodesSheet(email: email, done: done)
            }
        }
    }
}

private extension StepKind {
    var symbol: String {
        switch self {
        case .webauthn: "touchid"
        case .totp: "iphone"
        case .device: "laptopcomputer.and.iphone"
        }
    }
}

/* MARK: The first page */

struct TwoStepView: View {
    @Environment(DriveStore.self) private var store
    let settings: TwoStepSettings

    var body: some View {
        List {
            TwoStepUnread(settings: settings)
            if let status = settings.current {
                if status.on { ways(status) } else { choices(status) }
                if !settings.events.isEmpty {
                    Section { NavigationLink(value: SettingsRoute.twoStepActivity) { SettingsRow(title: "Recent activity") }.alpineRow() }
                }
            }
        }
        .listStyle(.insetGrouped)
        .alpineGrouped()
        .listSectionSpacing(Alpine.Space.s4)
        .navigationTitle("Two-step sign-in")
        .screenChrome(title: "Two-step sign-in", badge: settings.current?.on == true ? "On" : nil)
        .task(id: store.sessionKey) { await settings.load(store) }
        .refreshable { await settings.load(store) }
    }

    /* Off: the ways to turn it on. One that can't be used from here stays, and says why. */
    private func choices(_ status: TwoStepStatus) -> some View {
        Section {
            choice(.webauthn, badge: settings.passkeys ? "Easiest" : nil, note: settings.passkeys ? nil : StepWords.keysInBrowser, usable: settings.passkeys) { .key(first: true) }
            choice(.totp, usable: true) { .app(.on) }
            if status.showsDevice {
                choice(.device, note: status.deviceNote, usable: status.canTurnOnDevice(ownKey: settings.ownKey)) { .device(first: true) }
            }
        } header: {
            Text(StepWords.turnOnIntro).font(Theme.Text.callout).foregroundStyle(Alpine.ink).textCase(nil).padding(.bottom, Alpine.Space.s1)
        }
    }

    private func choice(_ kind: StepKind, badge: String? = nil, note: String? = nil, usable: Bool, opens: @escaping () -> TwoStepSettings.Open) -> some View {
        Button { settings.open = opens() } label: { WayRow(symbol: kind.symbol, title: kind.words, badge: badge, note: note ?? kind.needs, usable: usable) }
            .disabled(!usable).alpineRow()
    }

    /* On: each way and what it is now. A way the account hasn't got opens its setup, one it has its page. */
    @ViewBuilder private func ways(_ status: TwoStepStatus) -> some View {
        Section {
            if !status.keys.isEmpty {
                way(.webauthn, status, title: status.keys.count > 1 ? "Passkeys" : nil)
            } else if status.canAddKey(passkeys: settings.passkeys) {
                add(.webauthn, status) { .key(first: false) }
            } else {
                SettingsRow(title: StepKind.webauthn.words, value: status.value(.webauthn), note: StepWords.keysInBrowser).alpineRow()
            }
            if status.app != nil { way(.totp, status) } else { add(.totp, status) { .app(.add) } }
            if status.showsDevice {
                if status.device != nil {
                    way(.device, status)
                } else if status.canTurnOnDevice(ownKey: settings.ownKey) {
                    add(.device, status) { .device(first: false) }
                } else {
                    SettingsRow(title: StepKind.device.words, value: status.deviceNote == nil ? status.value(.device) : nil, note: status.deviceNote).alpineRow()
                }
            }
            NavigationLink(value: SettingsRoute.backupCodes) {
                SettingsRow(title: "Backup codes", value: status.codesLeft, valueColour: status.codesLow ? Alpine.warning : Alpine.inkMuted)
            }
            .alpineRow()
        }
    }

    private func way(_ kind: StepKind, _ status: TwoStepStatus, title: String? = nil) -> some View {
        NavigationLink(value: SettingsRoute.twoStepWay(kind)) {
            SettingsRow(title: title ?? kind.words, value: status.value(kind), valueColour: kind == .totp && status.totpFrozen ? Alpine.warning : Alpine.inkMuted)
        }
        .alpineRow()
    }

    private func add(_ kind: StepKind, _ status: TwoStepStatus, opens: @escaping () -> TwoStepSettings.Open) -> some View {
        Button { settings.open = opens() } label: { SettingsRow(title: kind.words, value: status.value(kind), end: .opens) }.alpineRow()
    }
}

/* In place of what a two-step page shows, while that is being read or couldn't be: an old answer is never offered as if it stood. */
private struct TwoStepUnread: View {
    @Environment(DriveStore.self) private var store
    let settings: TwoStepSettings

    var body: some View {
        if !settings.problem.isEmpty {
            NotRead(words: settings.problem, colour: Alpine.danger) { await settings.load(store) }
        } else if settings.reading {
            Section { ProgressView().frame(maxWidth: .infinity).alpineRow() }
        }
    }
}

/* A way to confirm it's you: its sign, its name, what it takes, and an arrow while it can be chosen. */
struct WayRow: View {
    let symbol: String
    let title: String
    var badge: String?
    let note: String
    var usable = true

    var body: some View {
        HStack(spacing: Alpine.Space.s3) {
            Image(systemName: symbol).font(.title2).foregroundStyle(usable ? Alpine.primary : Alpine.inkMuted).frame(width: 30).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: Alpine.Space.s2) { name; mark }
                    VStack(alignment: .leading, spacing: 2) { name; mark }
                }
                Text(note).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if usable { SettingsArrow(symbol: "chevron.right") }
        }
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    private var name: some View { Text(title).foregroundStyle(usable ? Alpine.ink : Alpine.inkMuted) }
    @ViewBuilder private var mark: some View { if let badge { WordBadge(text: badge) } }
}

/* MARK: One way */

/* The page behind a way: the one passkey, the list of them, the app, or approving on another device. It goes when the way does. */
struct TwoStepWayView: View {
    @Environment(\.dismiss) private var dismiss
    let settings: TwoStepSettings
    let kind: StepKind
    /* One passkey of several, from their list. */
    var keyId: String?

    private var status: TwoStepStatus? { settings.status }
    private var key: TwoStepStatus.Method? {
        guard kind == .webauthn, let keys = status?.keys else { return nil }
        return keyId.map { id in keys.first { $0.id == id } } ?? (keys.count == 1 ? keys.first : nil)
    }

    private var title: String { kind == .webauthn && key == nil ? "Passkeys" : kind.words }
    private var gone: Bool { keyId != nil ? key == nil : status?.has(kind) != true }

    var body: some View {
        List {
            TwoStepUnread(settings: settings)
            if let status = settings.current {
                switch kind {
                case .webauthn:
                    if let key { one(key, status) } else { several(status) }
                case .totp:
                    if let app = status.app { authenticator(app, status) }
                case .device:
                    if let device = status.device { approving(device, status) }
                }
            }
        }
        .listStyle(.insetGrouped)
        .alpineGrouped()
        .listSectionSpacing(Alpine.Space.s4)
        .navigationTitle(title)
        .screenChrome(title: title)
        .onChange(of: gone, initial: true) { _, gone in if gone { dismiss() } }
    }

    @ViewBuilder private func one(_ key: TwoStepStatus.Method, _ status: TwoStepStatus) -> some View {
        Section {
            Button { settings.open = .rename(key) } label: { SettingsRow(title: "Name", value: key.shownName, end: .opens) }.alpineRow()
            dates(key)
            if key.synced { SettingsRow(title: "Saved in a password manager").alpineRow() }
            if keyId == nil { AskFirst(settings: settings, kind: .webauthn) }
        }
        if keyId == nil { another(status) }
        remove(key, status, "Remove passkey")
    }

    @ViewBuilder private func several(_ status: TwoStepStatus) -> some View {
        Section {
            ForEach(status.keys) { key in
                NavigationLink(value: SettingsRoute.twoStepKey(key.id)) { SettingsRow(title: key.shownName, note: key.line { DayWords.day($0) }) }.alpineRow()
            }
        }
        if status.choosing { Section { AskFirst(settings: settings, kind: .webauthn) } }
        another(status)
    }

    /* Only where this iPhone can make a key for this server; why not, where it can't. */
    @ViewBuilder private func another(_ status: TwoStepStatus) -> some View {
        let notes = status.keyNotes(passkeys: settings.passkeys)
        if status.canAddKey(passkeys: settings.passkeys) {
            Section {
                Button("Add another") { settings.open = .key(first: false) }.foregroundStyle(Alpine.primary).alpineRow().accessibilityLabel("Add another passkey or security key")
            }
        } else if !notes.isEmpty {
            Section {} footer: { VStack(alignment: .leading, spacing: Alpine.Space.s2) { ForEach(notes, id: \.self) { Text($0).foregroundStyle(Alpine.inkMuted) } } }
        }
    }

    @ViewBuilder private func authenticator(_ app: TwoStepStatus.Method, _ status: TwoStepStatus) -> some View {
        Section {
            if status.totpFrozen { SettingsRow(title: "Paused", note: "A backup code or your recovery phrase lifts the pause.", titleColour: Alpine.warning).alpineRow() }
            dates(app)
            AskFirst(settings: settings, kind: .totp)
        }
        Section { Button("Replace") { settings.open = .app(.replace) }.foregroundStyle(Alpine.primary).alpineRow().accessibilityLabel("Replace authenticator app") }
        remove(app, status, "Remove authenticator app")
    }

    @ViewBuilder private func approving(_ device: TwoStepStatus.Method, _ status: TwoStepStatus) -> some View {
        if device.createdAt != nil || device.lastUsedAt != nil || status.choosing {
            Section {
                dates(device)
                AskFirst(settings: settings, kind: .device)
            }
        }
        remove(device, status, "Turn off")
    }

    @ViewBuilder private func dates(_ method: TwoStepStatus.Method) -> some View {
        if let added = method.createdAt { SettingsRow(title: "Added", value: DayWords.day(added)).alpineRow() }
        if let used = method.lastUsedAt { SettingsRow(title: "Last used", value: DayWords.day(RoundedHour.latest(used))).alpineRow() }
    }

    /* The last way is not removed: turning it off is turning two-step sign-in off, and it says so. */
    private func remove(_ method: TwoStepStatus.Method, _ status: TwoStepStatus, _ words: String) -> some View {
        Section {
            Button(status.removesLast ? "Turn off two-step sign-in" : words, role: .destructive) { settings.open = .remove(method, last: status.removesLast) }
                .foregroundStyle(Alpine.danger).alpineRow()
        }
    }
}

/* Ask first, only while there is a choice. The one asked first can't be turned off, only another turned on. */
private struct AskFirst: View {
    @Environment(DriveStore.self) private var store
    let settings: TwoStepSettings
    let kind: StepKind

    var body: some View {
        if let status = settings.status, status.choosing, status.has(kind) {
            Toggle(isOn: Binding(get: { status.asksFirst(kind) }, set: { on in if on { settings.askFirst(kind, store) } })) {
                Text("Ask first").foregroundStyle(Alpine.ink)
            }
            .tint(Alpine.primaryFill).disabled(settings.moving || !status.canAskFirst(kind)).alpineRow()
        }
    }
}

/* MARK: Backup codes */

struct BackupCodesView: View {
    @Environment(\.dismiss) private var dismiss
    let settings: TwoStepSettings

    var body: some View {
        List {
            TwoStepUnread(settings: settings)
            if let status = settings.current, status.on {
                Section {
                    SettingsRow(title: "Backup codes", value: status.codesLeft, valueColour: status.codesLow ? Alpine.warning : Alpine.inkMuted).alpineRow()
                    Button("New codes") { settings.open = .codes }.foregroundStyle(Alpine.primary).alpineRow()
                }
            }
        }
        .listStyle(.insetGrouped)
        .alpineGrouped()
        .navigationTitle("Backup codes")
        .screenChrome(title: "Backup codes")
        .onChange(of: settings.status?.on == true, initial: true) { _, on in if !on { dismiss() } }
    }
}

/* MARK: Recent activity */

struct TwoStepActivityView: View {
    let settings: TwoStepSettings

    var body: some View {
        List {
            Section {
                ForEach(settings.events) { event in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(event.words).foregroundStyle(Alpine.ink)
                        Text([event.device, event.createdAt.map(Self.when)].compactMap { $0 }.joined(separator: " · "))
                            .font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted)
                    }
                    .accessibilityElement(children: .combine)
                    .alpineRow()
                }
            }
        }
        .listStyle(.insetGrouped)
        .alpineGrouped()
        .navigationTitle("Recent activity")
        .screenChrome(title: "Recent activity")
    }

    /* The day, and the minute as the emails carry it: "13 Nov, 14:08". */
    private static func when(_ date: Date) -> String { "\(DayWords.day(date)), \(date.formatted(date: .omitted, time: .shortened))" }
}
