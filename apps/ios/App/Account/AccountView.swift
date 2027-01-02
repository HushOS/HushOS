import HushOSKit
import SafariServices
import SwiftUI
import UIKit

/*
 * What stands on Settings, and what goes on while any page of it is open. The tab has one; where the server has Photos switched
 * on, Settings is a page on Home instead, behind the person's own picture, and Home's stack is this one.
 */
@MainActor @Observable
final class SettingsStack {
    /*
     * All of it values: its own pages (SettingsRoute) and a family's (FamilyRoute, so a folder pushed from a family stacks above
     * it and Back returns to it). A view-based destination beside value links popped the family page when a folder was pushed.
     */
    var path = NavigationPath() { didSet { if onHome, path.isEmpty { (open, onScreen) = (false, false) } } }
    /* Settings has finished appearing: a link may push onto its stack. */
    var onScreen = false
    /* Settings, or a page of it, is open. */
    private(set) var open = true
    let onHome: Bool
    let notifications = NotificationSettings()
    let twoStep = TwoStepSettings()

    init(onHome: Bool = false) {
        self.onHome = onHome
        open = !onHome
    }

    /* Settings itself, whatever was open there. */
    func root() { path = onHome ? NavigationPath([HomePage.settings]) : NavigationPath() }

    func begin() {
        guard onHome, !open else { return }
        open = true
        root()
    }

    /* What opened the app names a page: it stands on Settings itself, so Back leads there. */
    func show(_ route: some Hashable) {
        root()
        path.append(route)
    }
}

/* Pages of Home's that are values on its stack. */
enum HomePage: Hashable { case settings }

/*
 * Settings (DESIGN.md), a tab of its own: who is signed in, Plan and storage with Trash, the family and
 * Contacts, then Sign-in and security, Devices, Notifications and Advanced as pages of their own
 * (SettingsPages.swift), Help and About, and Sign out last, away from Delete account, which is in Profile.
 * Every row is what it is, what it is now, and an arrow. The app sells nothing and never points to where
 * plans are bought (App Review 3.1.3(f)): it shows the plan's name and storage, and the ways to make room
 * are Empty Trash and Remove earlier versions. A family member whose files draw from the family's pool sees
 * the family's plan and the pool's figures (PlanDisplay, docs/families-shared-pool.md 9).
 */
struct SettingsView: View {
    @State private var stack = SettingsStack()

    var body: some View {
        NavigationStack(path: $stack.path) { SettingsPage(stack: stack) }
            .modifier(SettingsAtWork(stack: stack))
    }
}

/* On the stack Settings stands on and not on its first page, so it goes on while any page in it is open. */
struct SettingsAtWork: ViewModifier {
    @Environment(AppModel.self) private var model
    @Environment(DriveStore.self) private var store
    @Environment(\.scenePhase) private var scenePhase
    let stack: SettingsStack

    private struct Watch: Equatable { let phase: ScenePhase, open: Bool }
    private var watch: Watch { Watch(phase: scenePhase, open: stack.open) }

    func body(content: Self.Content) -> some View {
        content
            .twoStepSheets(stack.twoStep, email: model.user?.email ?? "", store: store)
            .onChange(of: store.route, initial: true) { _, link in openTrash(link) }
            .onChange(of: stack.onScreen) { _, _ in openTrash(store.route); openFamily(store.familyToOpen); openDevices(PhonePush.shared.opening); openBackup(TransferNotices.shared.opening) }
            .onChange(of: PhonePush.shared.opening, initial: true) { _, target in openDevices(target) }
            .onChange(of: TransferNotices.shared.opening, initial: true) { _, target in openBackup(target) }
            .onChange(of: store.familyToOpen, initial: true) { _, route in openFamily(route) }
            // Notifications: read on appearing and whenever HushOS comes back (from the phone's settings, the switch follows what iOS allows).
            .task(id: watch) { if scenePhase == .active, stack.open { await stack.notifications.load() } }
            // Requests from another device to confirm it's you: looked for every five seconds while Settings (any page of it)
            // is on screen and the app is in front. Nothing looks in the background.
            .task(id: watch) {
                while scenePhase == .active, stack.open, !Task.isCancelled {
                    await ApprovalInbox.shared.load()
                    try? await Task.sleep(for: .seconds(5))
                }
            }
            // The app's own ask turned notifications on: the switch reads again.
            .onChange(of: PhonePush.shared.changed) { _, _ in if stack.open { Task { await stack.notifications.load() } } }
            // The session replaced under the pages (a sign-in from the Files app).
            .onChange(of: store.sessionKey) { stack.twoStep.replaced(store) }
            // Left a family: its pool and plan stop showing here.
            .onChange(of: store.accountGeneration) { _, _ in if stack.open { Task { await store.loadAccount() } } }
    }

    /* A family opened by the app (a join just finished), as its own row pushes it. */
    private func openFamily(_ route: FamilyRoute?) {
        guard stack.onScreen, case .people? = route, let route else { return }
        store.familyToOpen = nil
        stack.show(route)
    }

    /* A tapped security notice: Devices, once Settings is on screen. */
    private func openDevices(_ target: PushOpening?) {
        guard stack.onScreen, target == .devices else { return }
        PhonePush.shared.opening = nil
        stack.show(SettingsRoute.devices)
    }

    /* A tapped notice of photo backup. */
    private func openBackup(_ target: TransferNotices.Target?) {
        guard stack.onScreen, target == .backup else { return }
        TransferNotices.shared.opening = nil
        if PhotoBackup.open { stack.show(SettingsRoute.photos) }
    }

    private func openTrash(_ link: AppLink?) {
        guard stack.onScreen, link == .trash else { return }
        store.route = nil
        stack.show(SettingsRoute.trash)
    }
}

struct SettingsPage: View {
    @Environment(AppModel.self) private var model
    @Environment(DriveStore.self) private var store
    let stack: SettingsStack
    @State private var showingPeople = false
    @State private var signingOut = false
    @State private var appearance = Appearance.current
    /* Where another page of Settings leads (Photos to the plan, or the Trash). */
    @State private var next: SettingsRoute?
    private var notifications: NotificationSettings { stack.notifications }
    private var twoStep: TwoStepSettings { stack.twoStep }

    var body: some View {
        List {
            Section {
                NavigationLink(value: SettingsRoute.profile) { profile }.alpineRow()
            } header: {
                if store.offline { OfflineCapsule().textCase(nil).listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: Alpine.Space.s3, trailing: 0)) }
            }
            Section {
                NavigationLink(value: SettingsRoute.plan) {
                    SettingsRow(symbol: "externaldrive", title: "Plan and storage", value: storage, note: planNote, noteColour: plan.lineColour)
                }
                .alpineRow()
                NavigationLink(value: SettingsRoute.trash) { SettingsRow(symbol: "trash", title: "Trash", value: trash) }.alpineRow()
            }
            Section {
                FamilySettingsRows()
                Button { showingPeople = true } label: {
                    SettingsRow(symbol: "person.text.rectangle", title: "Contacts", value: count(store.accountContacts), end: .opens)
                }
                .alpineRow()
            }
            Section {
                NavigationLink(value: SettingsRoute.security) { SettingsRow(symbol: "lock.shield", title: "Sign-in and security") }.alpineRow()
                NavigationLink(value: SettingsRoute.devices) {
                    SettingsRow(symbol: "laptopcomputer.and.iphone", title: "Devices", value: count(store.accountDevices))
                }
                .alpineRow()
                // Hidden on a server with notifications off, or with no relay this app can use.
                if notifications.available {
                    NavigationLink(value: SettingsRoute.notifications) {
                        SettingsRow(symbol: "bell", title: "Notifications", value: notifications.phone ? "On" : "Off")
                    }
                    .alpineRow()
                }
                if PhotoBackup.open { NavigationLink(value: SettingsRoute.photos) { SettingsRow(symbol: "photo.on.rectangle", title: "Photos") }.alpineRow() }
                NavigationLink(value: SettingsRoute.appearance) { SettingsRow(symbol: "sun.max", title: "Appearance", value: appearance.words) }.alpineRow()
                NavigationLink(value: SettingsRoute.advanced) { SettingsRow(symbol: "slider.horizontal.3", title: "Advanced") }.alpineRow()
            }
            Section {
                // Not on a server from before the page.
                if store.accountInvite != InviteAnswer.none { NavigationLink(value: SettingsRoute.invite) { SettingsRow(symbol: "gift", title: "Invite friends") }.alpineRow() }
                // The signed-in server's own help page, as its policies are.
                Button { PolicyLinks.open(Auth.supportURL(origin: model.origin)) } label: { SettingsRow(symbol: "questionmark.circle", title: "Help", end: .web) }.alpineRow()
                NavigationLink(value: SettingsRoute.about) { SettingsRow(symbol: "info.circle", title: "About HushOS", value: AboutView.version) }.alpineRow()
            }
            Section {
                Button { signingOut = true } label: { SettingsRow(symbol: "rectangle.portrait.and.arrow.right", title: "Sign out", danger: true) }.alpineRow()
            }
        }
        .listStyle(.insetGrouped)
        .alpineGrouped()
        .listSectionSpacing(Alpine.Space.s4)
        .navigationTitle("Settings")
        .screenChrome(title: "Settings", root: !stack.onHome)
        .navigationDestination(for: SettingsRoute.self) { page($0).environment(store).environment(model) }
        .navigationDestination(item: $next) { page($0).environment(store).environment(model) }
        // A family's page, pushed by value and declared at the stack's root (FamilyRoute).
        .familyDestinations(store: store) { stack.root() }
        .sheet(isPresented: $showingPeople) { PeopleView().environment(store) }
        #if DEBUG
        // Evidence runs: -HushOSPeople YES opens Contacts (DebugStart).
        .task { if DebugStart.people { showingPeople = true } }
        #endif
        .signOutQuestion($signingOut, model: model, store: store)
        // A link to the Trash pushes it once Settings has finished appearing, as a tap would (Appeared.swift).
        .onFinishedAppearing { stack.onScreen = true }
        .refreshable {
            await load()
            await store.refreshFamilies()
        }
        .task {
            // Side by side: the plan and storage don't wait for the Trash.
            async let trash: Void = store.refreshTrash()
            async let figures: Void = load()
            _ = await (trash, figures)
            await store.refreshFamilies()
        }
    }

    @ViewBuilder private func page(_ route: SettingsRoute) -> some View {
        switch route {
        case .profile: ProfileView()
        case .plan: PlansView()
        case .trash: TrashView()
        case .security: SecurityView()
        case .appLock: AppLockView()
        case .twoStep: TwoStepView(settings: twoStep).onDisappear { Task { await store.loadTwoStep() } }
        case .twoStepWay(let kind): TwoStepWayView(settings: twoStep, kind: kind)
        case .twoStepKey(let id): TwoStepWayView(settings: twoStep, kind: .webauthn, keyId: id)
        case .backupCodes: BackupCodesView(settings: twoStep)
        case .twoStepActivity: TwoStepActivityView(settings: twoStep)
        case .devices: DevicesView()
        case .notifications: NotificationsView(model: notifications)
        case .appearance: AppearanceView(chosen: $appearance)
        case .advanced: AdvancedView()
        case .server: SelfHostingView(readOnly: true)
        case .invite: InviteView()
        case .about: AboutView()
        case .photos: BackupPages(vault: store.vault, onPlan: { next = .plan }, onTrash: { next = .trash })
        }
    }

    private func load() async { await store.loadAccount() }

    /* Avatar, name and email: the row that opens Profile. */
    private var profile: some View {
        HStack(spacing: Alpine.Space.s3) {
            PersonAvatar(name: model.user?.name.isEmpty == false ? model.user!.name : (model.user?.email ?? ""), seed: model.user?.id ?? "", size: 52)
            VStack(alignment: .leading, spacing: 2) {
                Text(model.user.map { $0.name.isEmpty ? "Signed in" : $0.name } ?? "Signed in").font(Theme.Text.headline).foregroundStyle(Alpine.ink)
                if let email = model.user?.email, !email.isEmpty {
                    Text(email).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted).lineLimit(1).truncationMode(.middle)
                }
            }
        }
        .padding(.vertical, Alpine.Space.s1)
        .accessibilityElement(children: .combine)
    }

    private var plan: PlanDisplay { PlanDisplay(allowance: store.accountAllowance, billing: store.accountBilling) }

    /* "6.0 MB of 2 GB"; nothing before it was read. */
    private var storage: String? { store.accountAllowance.map { "\(formatSpace($0.used)) of \(formatQuota($0.quota))" } }

    /* Only what somebody has to know without opening the page: a payment that didn't go through, a plan that gives nothing. */
    private var planNote: String? { plan.overdue ? PlanDisplay.overdueLine : plan.lapsed?.line }

    private var trash: String? {
        // Beside the family folders' Trash, which isn't read here: My files' size or "Empty" would speak for both.
        // Neither does it speak before this phone knows whether there is a family, nor before My files' Trash was read.
        if store.trashFamily != nil || store.familiesServed == nil || store.trashes[.mine]?.loaded != true { return nil }
        let number = store.trashes[.mine]?.list.count ?? 0
        guard number > 0 else { return "Empty" }
        let size = store.trash.compactMap(\.item.size).reduce(0, +)
        return size > 0 ? formatBytes(Int64(size)) : number == 1 ? "1 item" : "\(number) items"
    }

    private func count(_ number: Int?) -> String? { number.map { $0 == 0 ? "None" : "\($0)" } }
}

/* The board's settings glyph: a small tinted square, the way iOS Settings marks its rows. */
struct SettingsGlyph: View {
    let symbol: String
    var muted = false
    var danger = false

    var body: some View {
        Image(systemName: symbol).font(.system(size: 15, weight: .semibold))
            .foregroundStyle(danger ? Alpine.danger : muted ? Alpine.ink : Alpine.onTint)
            .frame(width: 30, height: 30)
            .background(danger ? Alpine.dangerSoft : muted ? Alpine.ink.opacity(0.07) : Alpine.tint, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
            .accessibilityHidden(true)
    }
}

/* A meter, plain or split into files, earlier versions and trash. */
struct StorageMeter: View {
    var used: Int64
    var quota: Int64
    var versions: Int64 = 0
    var trash: Int64 = 0
    var simple = false
    var height: CGFloat = 10

    var body: some View {
        GeometryReader { geo in
            let total = Double(max(quota, 1))
            let width = geo.size.width
            let files = max(0, used - versions - trash)
            HStack(spacing: simple ? 0 : 2) {
                if simple {
                    Capsule().fill(Alpine.primary).frame(width: width * min(1, Double(used) / total))
                } else {
                    Rectangle().fill(Alpine.primary).frame(width: width * min(1, Double(files) / total))
                    Rectangle().fill(Alpine.primary.opacity(0.45)).frame(width: width * min(1, Double(versions) / total))
                    Rectangle().fill(Alpine.inkMuted).frame(width: width * min(1, Double(trash) / total))
                }
                Spacer(minLength: 0)
            }
            .frame(height: height)
            .background(Alpine.rule)
            .clipShape(Capsule())
        }
        .frame(height: height)
        .accessibilityElement()
        .accessibilityLabel("\(formatSpace(used)) of \(formatQuota(quota)) used")
    }
}

/* MARK: Plan and storage */

extension PlanDisplay {
    static let overdueLine = "Payment overdue"
    /* A payment didn't go through on the plan shown (never while the storage is a family's pool: that is its payer's). */
    var overdue: Bool { subscription?.status == "past_due" }

    /* Whose plan it is, why a lapsed one gives nothing, or when the live one renews or ends; nothing for Free. */
    var line: String? {
        if let source { return source }
        if let lapsed { return lapsed.line }
        guard let subscription else { return nil }
        if overdue { return Self.overdueLine }
        guard let date = parseDate(subscription.currentPeriodEnd)?.formatted(.dateTime.day().month(.abbreviated).locale(.dayMonth)) else { return nil }
        return "\(subscription.cancelAtPeriodEnd ? "Ends" : "Renews") \(date)"
    }

    /* The plan's line: the danger colour while a payment is overdue or failed, ink while paused. */
    var lineColour: Color {
        if overdue || lapsed?.paused == false { return Alpine.danger }
        return lapsed != nil ? Alpine.ink : Alpine.inkMuted
    }
}

/* What fills the space, not just a bar: earlier versions and Trash are rows of their own, each with its way to clear it. */
struct PlansView: View {
    @Environment(DriveStore.self) private var store
    /* What the question is about, as it was pressed: what goes is held to that. */
    @State private var removing: EarlierVersions.Asked?
    @State private var working = false

    private var allowance: StorageAllowance? { store.accountAllowance }
    /* Then the total is files and the Trash, without them. */
    private var makeRoom: Bool { allowance?.versionsMakeRoom == true }
    private func listed(_ figures: StorageBreakdown) -> StorageParts { figures.parts(of: allowance?.own ?? 0, makeRoom: makeRoom) }
    private var parts: StorageParts { store.accountBreakdown.map { listed($0) } ?? StorageParts(files: used, versions: 0, trash: 0) }
    private var versions: Int64 { parts.versions }
    private var trash: Int64 { parts.trash }
    private var used: Int64 { allowance?.used ?? 0 }
    private var plan: PlanDisplay { PlanDisplay(allowance: allowance, billing: store.accountBilling) }

    var body: some View {
        List {
            Section {} header: {
                VStack(alignment: .leading, spacing: Alpine.Space.s3) {
                    HStack(alignment: .firstTextBaseline, spacing: Alpine.Space.s2) {
                        Text(formatSpace(used)).font(Theme.Text.titleLarge).foregroundStyle(Alpine.ink)
                        Text("of \(formatQuota(allowance?.quota ?? 0)) used").font(.body).foregroundStyle(Alpine.inkMuted)
                    }
                    .padding(.horizontal, Alpine.Space.s1)
                    // In a pool the total is counted in whole GB, part by part, and is everyone's: one plain bar.
                    StorageMeter(used: used, quota: allowance?.quota ?? 1, versions: makeRoom ? 0 : versions, trash: trash, simple: plan.family != nil).padding(.horizontal, Alpine.Space.s1)
                }
                .textCase(nil)
                .listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: Alpine.Space.s2, trailing: 0))
            }
            Section {
                // No Files row in a pool: the rest is everyone's (the family folders and each member's
                // own files), and this person's exact bytes taken off a rounded total mean nothing.
                if plan.family == nil { part(Alpine.primary, SettingsRow(title: "Files", value: formatSpace(parts.files))).alpineRow() }
                // Pressed, it asks before anything goes; with none there is nothing to press.
                if working {
                    HStack { part(versionsColour, SettingsRow(title: "Earlier versions")); ProgressView() }
                        .accessibilityElement(children: .combine).accessibilityValue("Removing").alpineRow()
                } else if let asked = store.accountBreakdown?.asked(shown: versions) {
                    Button { removing = asked } label: { part(versionsColour, SettingsRow(title: "Earlier versions", value: formatSpace(versions), end: .opens)) }
                        .accessibilityHint("Remove earlier versions").alpineRow()
                } else {
                    part(versionsColour, SettingsRow(title: "Earlier versions", value: "None")).alpineRow()
                }
                NavigationLink(value: SettingsRoute.trash) { part(Alpine.inkMuted, SettingsRow(title: plan.family == nil ? "Trash" : "Your trash", value: trash > 0 ? formatSpace(trash) : "Empty")) }.alpineRow()
            } footer: {
                if let family = plan.family { Text("Shared with \(family), in whole GB.\(makeRoom ? "" : " Trash and earlier versions count too.")").foregroundStyle(Alpine.inkMuted) }
            }
            Section {
                SettingsRow(title: "Plan", value: "\(plan.name), \(formatQuota(allowance?.quota ?? 0))", note: plan.line, noteColour: plan.lineColour).alpineRow()
            } footer: {
                // Said, never linked: the app holds no way to where plans are paid for (App Review 3.1.3(f)).
                if let lapsed = plan.lapsed { Text("\(lapsed.room) Nothing is deleted, but uploads pause while you’re over it.").foregroundStyle(Alpine.inkMuted) }
            }
        }
        .listStyle(.insetGrouped)
        .alpineGrouped()
        .navigationTitle("Plan and storage")
        .screenChrome(title: "Plan and storage")
        .alert(EarlierVersions.asks, isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }), presenting: removing) { asked in
            Button("Cancel", role: .cancel) {}
            Button("Remove", role: .destructive) { removeVersions(asked) }
        } message: { asked in
            Text(asked.words)
        }
        .refreshable { await store.loadAccount() }
        // Read again on the way back from Trash too, which may have been emptied.
        .task { await store.loadAccount() }
    }

    /* No part of the meter once they make room. */
    private var versionsColour: Color? { makeRoom ? nil : Alpine.primary.opacity(0.45) }

    /* A row with the colour its part has in the meter; one with no part there keeps the place, in line with the others. */
    private func part(_ colour: Color?, _ row: SettingsRow) -> some View {
        HStack(spacing: Alpine.Space.s2) {
            Circle().fill(colour ?? .clear).frame(width: 10, height: 10).accessibilityHidden(true)
            row
        }
    }

    /* The store's to finish and to tell of: it goes on when this screen goes. */
    private func removeVersions(_ asked: EarlierVersions.Asked) {
        working = true
        Task { [store] in
            await store.discardEarlierVersions(asked)
            await store.loadAccount()
            working = false
        }
    }
}

/*
 * Not enough room, when an upload doesn't fit: Empty Trash, or Remove earlier versions where those take room, each asked first,
 * which free space here and send the failed uploads again. Unlike the web there is no
 * way to a bigger plan (App Review 3.1.3(f)).
 */
struct StorageFullSheet: View {
    @Environment(DriveStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let rows: [TransferRowModel]
    @State private var allowance: StorageAllowance?
    @State private var billing: BillingSummary?
    @State private var breakdown: StorageBreakdown?
    @State private var busy: String?
    /* What emptying the Trash would take of what came through links couldn't be told, or is from too many of them: nothing was asked. */
    @State private var loss: WaitingLoss?
    @State private var onScreen = false
    /* What each question is about, as it was pressed: what goes is held to that. */
    @State private var emptying = DeletionAsk<EmptyTrashAsk>()
    @State private var removing: EarlierVersions.Asked?
    /* Something pressed here didn't free all of it, nobody can tell, or it was freed elsewhere. */
    @State private var unsettled = false

    private var waiting: [TransferRowModel] { rows.filter(\.noRoom) }
    /* Then they made room already: only the Trash is left to empty, and gives back what it takes without its own. */
    private var makeRoom: Bool { allowance?.versionsMakeRoom == true }
    private var trash: Int64 { breakdown?.parts(of: allowance?.own ?? 0, makeRoom: makeRoom).trash ?? 0 }
    /* Only once it is known whether they take any. */
    private var versions: EarlierVersions.Asked? { allowance.flatMap { breakdown?.asked(toFreeRoomOf: $0) } }

    private var needed: Int64 { waiting.compactMap(\.needs).reduce(0, +) }
    /* Room came from elsewhere since: nothing needs to go, only to be sent again. */
    private var enough: Bool { needed > 0 && (allowance?.free ?? 0) >= needed }

    private var nothingToFree: Bool { trash == 0 && versions == nil && breakdown != nil && allowance != nil }

    /* What was pressed, with what it said then. */
    private enum Way {
        case trash(TrashShown)
        case versions(EarlierVersions.Asked)
    }

    var body: some View {
        NavigationStack {
            List {
                Section {} header: {
                    Text(explanation).font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted).textCase(nil)
                }
                Section {
                    if trash > 0 {
                        Button { askToEmpty() } label: { option("trash", "Empty Trash", busy == "trash" ? "Emptying…" : "Frees \(formatSpace(trash))") }
                            .disabled(busy != nil)
                            .confirmationDialog(TrashShown.asks, isPresented: asks(again: false), titleVisibility: .visible, presenting: emptying.what) { asked in
                                Button("Empty Trash", role: .destructive) { free(.trash(asked.shown)) }
                            } message: { asked in
                                Text(asked.words)
                            }
                            .alpineRow()
                        if loss != nil { WaitingLossLine(loss: loss) { askToEmpty() }.disabled(busy != nil).alpineRow() }
                    }
                    if let versions, let removable = breakdown?.removable {
                        Button { removing = versions } label: { option("clock.arrow.circlepath", "Remove earlier versions", busy == "versions" ? "Removing…" : removable.bytes > 0 ? "Frees \(removable.all ? "" : "at least ")\(formatSpace(removable.bytes))" : "") }
                            .disabled(busy != nil).alpineRow()
                    }
                } footer: {
                    if nothingToFree, !enough {
                        Text("Move files you don’t need to the Trash, empty it, then try again.").foregroundStyle(Alpine.inkMuted)
                    }
                }
            }
            .listStyle(.insetGrouped)
            .alpineGrouped()
            .navigationTitle("Not enough room")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Not now") { dismiss() } }
                // Room may have come from elsewhere: this deletes nothing.
                if (nothingToFree || unsettled || enough) && !waiting.isEmpty {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Try again") {
                            send(waiting)
                            dismiss()
                        }
                        .disabled(busy != nil)
                    }
                }
            }
            .alert(EarlierVersions.asks, isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }), presenting: removing) { asked in
                Button("Cancel", role: .cancel) {}
                Button("Remove", role: .destructive) { free(.versions(asked)) }
            } message: { asked in
                Text(asked.words)
            }
            // Refused for files that came in through links since: asked again, from here, since the row may be gone by then.
            .alert(TrashShown.asks, isPresented: asks(again: true), presenting: emptying.what) { asked in
                Button("Cancel", role: .cancel) {}
                if asked.loss.isKnown { Button("Empty Trash", role: .destructive) { free(.trash(asked.shown)) } } else if asked.loss == .failed { Button("Try again") { askToEmpty(after: asked.after) } }
            } message: { asked in
                Text(asked.words)
            }
            .onAppear { onScreen = true }
            .onDisappear { onScreen = false }
            // Separate tasks, so a slow billing answer never holds back the ways to free room.
            .task { allowance = try? await Auth.storage() }
            .task { billing = try? await Auth.billing() }
            .task { breakdown = try? await store.vault.storageBreakdown() }
        }
        .presentationDetents([.medium, .large])
    }

    private var explanation: String {
        // What the server checks uploads against (StorageAllowance.free), never quota less used.
        let free = allowance.map { formatSpace($0.free) + ($0.pool == nil ? "" : " in the family’s storage") } ?? "little room"
        let what = waiting.count == 1 ? "“\(waiting[0].name)”" : waiting.isEmpty ? "This upload" : "These \(waiting.count) files"
        let needs = needed > 0 ? " need\(waiting.count == 1 ? "s" : "") \(formatSpace(needed))," : " doesn’t fit, "
        // A plan whose payment failed, or that is paused, is why the room is Free's: said first (never while pooled).
        let lapsed = allowance.flatMap { PlanDisplay(allowance: $0, billing: billing).lapsed }.map { $0.room + " " } ?? ""
        return "\(lapsed)\(what)\(needs) and \(free) is free.\(enough ? "" : makeRoom ? " Trash counts too." : " Trash and earlier versions count too.")"
    }

    private func option(_ symbol: String, _ title: String, _ detail: String) -> some View {
        HStack(spacing: Alpine.Space.s3) {
            Image(systemName: symbol).foregroundStyle(Alpine.ink).frame(width: 24)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).foregroundStyle(Alpine.ink)
                if !detail.isEmpty { Text(detail).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted) }
            }
            Spacer()
        }
        .contentShape(Rectangle())
    }

    private func asks(again: Bool) -> Binding<Bool> {
        Binding(get: { emptying.shown && (emptying.what?.after != nil) == again }, set: { if !$0 { emptying.shown = false } })
    }

    /* Its figures and what waits there are read for each question. Without the second nothing is asked, and its line offers another try. */
    private func askToEmpty(after refused: EmptyTrashAsk.Refused? = nil) {
        let token = emptying.begin(), session = store.sessionKey
        busy = "asking"
        loss = nil
        Task {
            let asked = await store.askToEmptyTrash(after: refused)
            busy = nil
            guard session == store.sessionKey else { return }
            if asked?.shown.nothing == true {
                emptying.over(token)
                // Emptied elsewhere, so there may be room by now: Try again is offered beside what could still be removed.
                unsettled = true
                breakdown = (try? await store.vault.storageBreakdown()) ?? breakdown
                allowance = (try? await Auth.storage()) ?? allowance
            } else if let asked, asked.loss.isKnown || asked.after != nil { emptying.counted(asked, token) } else {
                emptying.over(token)
                loss = asked?.loss ?? .failed
            }
        }
    }

    /*
     * Frees the space, then sends again what waited as this was pressed, with the sheet still there or not. Not what goes into somebody
     * else's drive (`foregroundId`): no room came free there, so only Try again sends it.
     */
    private func free(_ way: Way) {
        if case .trash = way { busy = "trash" } else { busy = "versions" }
        let going = waiting.filter { $0.queuedId != nil }, session = store.sessionKey
        let names = going.count == 1 ? "“\(going[0].name)”" : "\(going.count) files"
        let again = going.isEmpty ? "" : " · uploading \(names) again"
        Task { [store] in
            // Not all of it went: that was said, and the sheet stays to try again.
            let ok = switch way {
            case .trash(let shown): await store.emptyOwnTrash(shown, also: again) { onScreen && emptying.follow($0) }
            case .versions(let asked): await store.discardEarlierVersions(asked, also: again)
            }
            busy = nil
            guard session == store.sessionKey else { return }
            guard ok else {
                unsettled = true
                breakdown = (try? await store.vault.storageBreakdown()) ?? breakdown
                allowance = (try? await Auth.storage()) ?? allowance
                return
            }
            send(going)
            dismiss()
        }
    }

    /* By their ids: one that isn't there any more, or has gone since, isn't sent. */
    private func send(_ rows: [TransferRowModel]) {
        for row in rows {
            if let id = row.queuedId { BackgroundTransfers.shared.retry(id) } else if let id = row.foregroundId { store.retry(id) }
        }
    }
}

/* MARK: Password and recovery */

/* "At least 12 characters…", reacting as you type, as the board's strength hint does. */
struct PasswordHint {
    let label: String
    let hint: String
    let score: Int

    init(_ password: String) {
        if password.isEmpty { (label, hint, score) = ("", "At least 12 characters. A few unrelated words work well.", 0); return }
        // Counted as the rule counts (SignupRules), so the hint and the refusal never disagree.
        let length = password.utf16.count
        if length > SignupRules.passwordMax { (label, hint, score) = ("Too long", "Use no more than \(SignupRules.passwordMax) characters.", 0); return }
        if length < SignupRules.passwordMin {
            let left = SignupRules.passwordMin - length
            (label, hint, score) = ("Too short", "\(left) more \(left == 1 ? "character" : "characters") to go.", 0)
            return
        }
        let kinds = [password.contains(where: \.isLowercase), password.contains(where: \.isUppercase), password.contains(where: \.isNumber),
                     password.contains { !$0.isLetter && !$0.isNumber && !$0.isWhitespace }, password.contains(where: \.isWhitespace)].filter { $0 }.count
        if length >= 20 || (length >= 14 && kinds >= 3) { (label, hint, score) = ("Strong", "Hard to guess", 3); return }
        if kinds >= 2 { (label, hint, score) = ("Good", "Add another word", 2); return }
        (label, hint, score) = ("Weak", "Easy to guess. Add a word.", 1)
    }

    var text: Text {
        guard !label.isEmpty else { return Text(hint) }
        let colour = score >= 2 ? Alpine.success : score == 1 ? Alpine.warning : Alpine.danger
        return Text("\(Text(label).foregroundStyle(colour).fontWeight(.semibold)) · \(hint)")
    }
}

struct ChangePasswordSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(AppModel.self) private var model
    @Environment(DriveStore.self) private var store
    @State private var current = ""
    @State private var new = ""
    @State private var confirm = ""
    @State private var pending = false
    @State private var error = ""
    /* The second step, for an account that has it on: its fields sit under the passwords. */
    @State private var step = StepUpModel(.password)

    private var mismatch: Bool { !confirm.isEmpty && confirm != new }

    var body: some View {
        NavigationStack {
            Form {
                SheetIntro(text: "Your other devices will be signed out.")
                if !error.isEmpty { Section { Label(error, systemImage: "exclamationmark.circle").foregroundStyle(Alpine.danger).listRowBackground(Alpine.dangerSoft) } }
                Section {
                    PasswordField(label: "Current", text: $current, content: .password).alpineRow()
                }
                Section {
                    PasswordField(label: "New", text: $new, content: .newPassword).alpineRow()
                    PasswordField(label: "Repeat", text: $confirm, content: .newPassword).alpineRow()
                } footer: {
                    if mismatch { Text("The new passwords don’t match.").foregroundStyle(Alpine.danger) } else { PasswordHint(new).text }
                }
                StepUpSections(step: step, disabled: pending)
                Section {
                    Button { submit() } label: { Text(pending ? "Changing…" : "Change password").frame(maxWidth: .infinity) }
                        .buttonStyle(PrimaryCapsuleStyle())
                        .disabled(pending || current.isEmpty || SignupRules.password(new) != nil || new != confirm)
                        .listRowBackground(Color.clear).listRowInsets(EdgeInsets())
                }
            }
            .passwordSheet()
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle("Change password")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
            .task { await step.prepare() }
        }
    }

    private func submit() {
        let sending: StepSending?
        do { sending = try step.prove() } catch { if !(error is StepUp.Unready) { self.error = ErrorWords.say(error) ?? "" }; return }
        // Read on the press: this form can be closed meanwhile, and someone else signed in by the time the server answers.
        guard let asked = SharedKeychain.session, let email = model.user?.email else { self.error = ErrorWords.generic; return }
        pending = true
        error = ""
        Task {
            do {
                // A passkey or security key is asked here, on this press; closed, nothing is sent and the form stays.
                let twoStep = try await step.answer(sending)
                try await Auth.changePassword(as: asked, current: current, new: new, twoStep: twoStep)
            } catch {
                if let words = await step.failed(error) { self.error = words }
                pending = false
                return
            }
            // The password is changed, whatever the sign-in after it does.
            store.notify("Password changed. Other devices are signed out.")
            do {
                // The server ends every session on a password change, as on the web; sign in again with the new one. An
                // account with two-step sign-in is asked for its step again there: the app goes to that screen.
                try await model.signIn(email: email, password: new, by: .change(asked))
                dismiss()
            } catch {
                if let words = ErrorWords.say(error) { self.error = words }
            }
            pending = false
        }
    }
}

/* A labelled secure field with an eye, as the sign-in screen has. */
struct PasswordField: View {
    let label: String
    @Binding var text: String
    /* Nil for a password typed only to confirm (Rotate account key, Delete account): not a sign-in, so nothing to save. */
    var content: UITextContentType? = .password
    /* A new password typed only once: Show and Hide are written out. */
    var once = false
    var wrong = false
    var focused: Binding<Bool>? = nil
    var submit: (() -> Void)? = nil
    @Environment(\.dynamicTypeSize) private var size

    var body: some View {
        let field = RevealingSecureField(label: label, placeholder: "Required", text: $text, content: content, focused: focused, submit: submit, says: once)
        // Beside the field only while the label fits there in one piece.
        if size.isAccessibilitySize {
            VStack(alignment: .leading) { Text(label).foregroundStyle(wrong ? Alpine.danger : Alpine.ink); field }
        } else {
            HStack {
                Text(label).foregroundStyle(wrong ? Alpine.danger : Alpine.ink).fixedSize().frame(minWidth: once ? nil : 90, alignment: .leading)
                field
            }
        }
    }
}

/* A password field with the eye at its end, as on sign-in: ShowablePasswordField shows the characters in place. */
struct RevealingSecureField: View {
    /* What VoiceOver calls it. */
    var label = "Password"
    let placeholder: String
    @Binding var text: String
    var content: UITextContentType? = .password
    var focused: Binding<Bool>? = nil
    var submit: (() -> Void)? = nil
    /* Show and Hide in words rather than the eye. */
    var says = false
    @State private var shown = false

    var body: some View {
        HStack {
            ShowablePasswordField(label: label, placeholder: placeholder, text: $text, shown: shown, content: content, focused: focused, submit: submit)
            Button { shown.toggle() } label: {
                if says { Text(shown ? "Hide" : "Show").fontWeight(.semibold).foregroundStyle(Alpine.primary) }
                else { Image(systemName: shown ? "eye.slash" : "eye").foregroundStyle(Alpine.inkMuted) }
            }
            .buttonStyle(.plain).accessibilityLabel(shown ? "Hide password" : "Show password")
        }
    }
}

/*
 * The 24 words, numbered: `columns` to a row, or as many fewer as leave room for the longest word there is (eight letters).
 * They are copied by hand from here, so no word is ever cut short, at any text size. Not drawn while the screen is recorded
 * or mirrored.
 */
struct PhraseGrid: View {
    let phrase: String
    var columns = 2
    @State private var capture = ScreenCapture.shared
    @State private var width: CGFloat = 0
    @ScaledMetric(relativeTo: .caption) private var numberWidth: CGFloat = 18
    @Environment(\.dynamicTypeSize) private var textSize

    private static let smallest: CGFloat = 0.7

    /* How many fit across `width`; before that is known, the number asked for. */
    private var fitting: Int {
        guard width > 0, columns > 1 else { return columns }
        let traits = UITraitCollection(preferredContentSizeCategory: UIContentSizeCategory(textSize))
        let size = UIFont.preferredFont(forTextStyle: .body, compatibleWith: traits).pointSize
        let word = ("mmmmmmmm" as NSString).size(withAttributes: [.font: UIFont.monospacedSystemFont(ofSize: size, weight: .regular)]).width * Self.smallest
        let around = numberWidth + 6 + Alpine.Space.s2 * 2
        return (2 ... columns).reversed().first { (width - Alpine.Space.s2 * CGFloat($0 - 1)) / CGFloat($0) >= word + around } ?? 1
    }

    var body: some View {
        if capture.active {
            Label("Hidden while your screen is recorded or shared.", systemImage: "eye.slash")
                .font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted)
        } else {
            grid
        }
    }

    @ViewBuilder private var grid: some View {
        let words = phrase.split(separator: " ").map(String.init)
        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: Alpine.Space.s2), count: fitting), alignment: .leading, spacing: Alpine.Space.s2) {
            ForEach(words.indices, id: \.self) { index in
                HStack(spacing: 6) {
                    Text("\(index + 1)").font(.caption.monospacedDigit()).foregroundStyle(Alpine.inkMuted).lineLimit(1).frame(width: numberWidth, alignment: .trailing)
                    Text(words[index]).font(.body.monospaced()).foregroundStyle(Alpine.ink).lineLimit(1).minimumScaleFactor(Self.smallest)
                }
                .padding(.horizontal, Alpine.Space.s2).padding(.vertical, 6)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Alpine.ground, in: RoundedRectangle(cornerRadius: Alpine.Radius.control))
            }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        .accessibilityElement(children: .combine)
    }
}

/* Save the kit: the web's kit file through the share sheet (Print, Save to Files, AirDrop). */
@MainActor
enum KitShare {
    private static weak var sheet: UIActivityViewController?
    private static var folder: URL?
    private static var task: Task<Void, Never>?

    /* The app left the screen: whoever comes back to it hasn't been checked, so the kit isn't waiting there to be sent. */
    static func close() {
        task?.cancel()
        sheet?.dismiss(animated: false)
        sheet = nil
        if let folder { try? FileManager.default.removeItem(at: folder) }
        folder = nil
    }

    /* `recovery`: the recovery key when the caller holds it (a rotation's, before any session can read it back); else it is read under `session`, the words' own. `taken`: something took the kit (the sheet wasn't just closed). */
    static func present(phrase: String, email: String, accountId: String, recovery: [String: Any]? = nil, as session: SharedKeychain.Session? = nil,
                        taken: @escaping @MainActor () -> Void = {}) {
        task?.cancel()
        if let recovery { return show(phrase: phrase, email: email, accountId: accountId, recovery: recovery, taken: taken) }
        let pressed = Foreground.shared.stay
        task = Task {
            let recovery = if let session { (try? await Auth.recoveryEnvelopeJSON(as: session)) ?? [:] } else { [String: Any]() }
            // The app left the screen since the button was pressed: whoever is there now didn't ask for this.
            guard !Task.isCancelled, Foreground.shared.stands(pressed) else { return }
            show(phrase: phrase, email: email, accountId: accountId, recovery: recovery, taken: taken)
        }
    }

    private static func show(phrase: String, email: String, accountId: String, recovery envelope: [String: Any], taken: @escaping @MainActor () -> Void) {
        let text = RecoveryKit.text(email: email, accountId: accountId, phrase: phrase, recovery: envelope)
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("kit-" + UUID().uuidString, isDirectory: true)
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let file = directory.appendingPathComponent(RecoveryKit.fileName)
        guard (try? text.write(to: file, atomically: true, encoding: .utf8)) != nil else { return }
        // Not into HushOS: a kit kept in the drive it opens is no way back into it. iOS excludes only its own activities by name.
        let item = NSItemProvider(contentsOf: file)
        item?.registerDataRepresentation(forTypeIdentifier: RecoveryKit.mark, visibility: .all) { done in done(Data(), nil); return nil }
        // No page to print beside it: iOS's print panel hands that on as a PDF, onto the clipboard and into HushOS too, and that counts as taken with nothing printed.
        let sheet = UIActivityViewController(activityItems: [item ?? file], applicationActivities: nil)
        // Not onto the clipboard: every app can read it, and Universal Clipboard takes it to the person's other devices.
        // A reading list is offered for a file sent this way, and is no place for it.
        sheet.excludedActivityTypes = [.copyToPasteboard, .addToReadingList]
        // The kit holds the phrase in plain text: gone once the sheet has handed it on or was dismissed.
        sheet.completionWithItemsHandler = { activity, completed, _, _ in
            try? FileManager.default.removeItem(at: directory)
            if completed, RecoveryKit.kept(by: activity?.rawValue, app: Bundle.main.bundleIdentifier ?? "com.hushos.app") { taken() }
        }
        guard let top = TextPrompt.topController() else { try? FileManager.default.removeItem(at: directory); return }
        (Self.sheet, folder) = (sheet, directory)
        top.present(sheet, animated: true)
    }
}

struct RecoveryPhraseSheet: View {
    @Environment(DriveStore.self) private var store
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    /* Asked every time the sheet opens, and again after the app was away. */
    @State private var check: PhraseCheck<OwnPhrase>?
    @State private var copied = false
    @State private var saved = false
    @State private var checking: OwnPhrase?

    var body: some View {
        NavigationStack {
            List {
                Section {} header: {
                    Text("These 24 words get you back in if you forget your password. Keep them private and offline: HushOS can’t recover them.")
                        .font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted).textCase(nil)
                }
                PhraseSections(check: check) { words in
                    let phrase = words.phrase
                    Section {
                        PhraseGrid(phrase: phrase).padding(.vertical, Alpine.Space.s2).alpineRow()
                    } footer: {
                        Text("Anyone with these words and access to your email can open your account.").foregroundStyle(Alpine.inkMuted)
                    }
                    BareSection {
                        HStack(spacing: Alpine.Space.s2) {
                            Button { KitShare.present(phrase: phrase, email: model.user?.email ?? "", accountId: model.user?.id ?? "", as: words.session) } label: {
                                Text("Save the kit").frame(maxWidth: .infinity)
                            }
                            .buttonStyle(PrimaryCapsuleStyle())
                            Button {
                                UIPasteboard.general.setItems([["public.utf8-plain-text": phrase]], options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(120)])
                                copied = true
                                Task { try? await Task.sleep(for: .seconds(1.6)); copied = false }
                            } label: { Label(copied ? "Copied" : "Copy", systemImage: copied ? "checkmark" : "doc.on.doc") }
                                .buttonStyle(SecondaryCapsuleStyle())
                        }
                    }
                    // Not yet marked as saved: say so, then pick three words back, as on the web and Android.
                    if !words.confirmed {
                        SavedCheck(saved: $saved, title: "Check three words") { checking = words }
                    }
                }
            }
            .listStyle(.insetGrouped)
            .alpineGrouped()
            .navigationTitle("Recovery phrase")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
            .navigationDestination(item: $checking) { words in
                CheckWordsView(words: words, done: { store.notify("Recovery phrase saved"); dismiss() })
            }
            .phraseGate(check, inFront: checking == nil)
            // The session replaced under the sheet (a sign-in from the Files app): what is shown, asked or picked is the old one's.
            .onChange(of: store.sessionKey, initial: true) {
                let now = PhraseCheck.own(store.vault, after: check)
                if now !== check { (check, checking, saved) = (now, nil, false) }
            }
        }
    }
}

/* Rotate account key (was "Rotate keys", then "Reset sharing keys"). Says when to use it and what changes, then shows the new phrase until it's saved. */
struct ResetKeysSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var password = ""
    @State private var pending = false
    @State private var error = ""
    /* The new words, shown at once; asked for like any others once the app was away. */
    @State private var check: PhraseCheck<OwnPhrase>?
    @State private var saved = false
    @State private var checking: OwnPhrase?
    @State private var step = StepUpModel(.masterKey)
    /* What the rotation made and for whom, and the new recovery key for the kit file: no session is left to read it with while the sign-in waits. */
    @State private var made = Made()
    /*
     * The sign-in after the rotation will stop at the second step, on a screen that replaces this one. It waits
     * until the new words are saved and checked here: they are shown only now, and they are what answers that step
     * for someone whose other methods are gone.
     */
    @State private var signInAfter = false
    /* The session the rotation was asked under: the sign-in after the words is its own (`SignInBy`). */
    @State private var session: SharedKeychain.Session?
    /* The rotation's reply was lost and nothing could say whether it was made. */
    @State private var uncertain = false

    var body: some View {
        NavigationStack {
            Form {
                if let check {
                    Section {} header: {
                        // Not signed in again (the sign-in waits for these words): the web's panel, in its words. Nothing could
                        // say whether the rotation was made (its reply was lost): the words are shown, and the old ones kept.
                        Text(uncertain ? StepWords.rotationUncertain
                            : signInAfter ? StepWords.newPhraseAfterRotation
                            : "Your old phrase no longer resets your password. Save these 24 words now, then destroy your old kit.")
                            .font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted).textCase(nil)
                    }
                    PhraseSections(check: check) { words in
                        Section {
                            PhraseGrid(phrase: words.phrase, columns: 3).padding(.vertical, Alpine.Space.s2).alpineRow()
                        } footer: {
                            if signInAfter { Text(StepWords.newPhraseOnce) }
                        }
                        Section {
                            VStack(spacing: Alpine.Space.s2) {
                                Button { KitShare.present(phrase: words.phrase, email: made.keys?.email ?? "", accountId: made.keys?.owner.userId ?? "", recovery: made.keys?.recovery) } label: {
                                    Text("Save the kit").frame(maxWidth: .infinity)
                                }
                                .buttonStyle(PrimaryCapsuleStyle())
                            }
                            .listRowBackground(Color.clear).listRowInsets(EdgeInsets())
                        }
                        SavedCheck(saved: $saved, title: signInAfter ? StepWords.newPhraseSaved : "I’ve saved it") { checking = words }
                    }
                } else {
                    SheetIntro(text: "Your recovery phrase is replaced, and your other devices are signed out.")
                    if !error.isEmpty { Section { Text(error).foregroundStyle(Alpine.danger).alpineRow() } }
                    Section {
                        PasswordField(label: "Password", text: $password, content: nil).alpineRow()
                    }
                    StepUpSections(step: step, disabled: pending)
                    Section {
                        Button { reset() } label: { Text(pending ? "Rotating…" : "Rotate account key").frame(maxWidth: .infinity) }
                            .buttonStyle(PrimaryCapsuleStyle()).disabled(pending || password.isEmpty)
                            .listRowBackground(Color.clear).listRowInsets(EdgeInsets())
                    }
                }
            }
            .passwordSheet()
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle(check == nil ? "Rotate account key" : signInAfter ? StepWords.newPhraseTitle : "Your new recovery phrase")
            .navigationBarTitleDisplayMode(.inline)
            // Not while the rotation is out: its new words come back to this sheet, and dismissed it would show them nowhere.
            .toolbar { if check == nil { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(pending) } } }
            .interactiveDismissDisabled(check != nil || pending)
            .phraseGate(check, inFront: checking == nil)
            .navigationDestination(item: $checking) { words in
                // No session is left to record the check with while the sign-in waits: the app records it once signed in.
                // Nothing confirmed the rotation: the account may still hold its old phrase, and a check of these words is not recorded against it.
                CheckWordsView(words: words, done: {
                    NoticeCenter.shared.show("Recovery phrase saved")
                    guard signInAfter, let session, let keys = made.keys else {
                        model.ownChange.released()
                        dismiss()
                        // A session that ended while the words were held was not said then: it is asked about now
                        // (nothing is shown when it is still live).
                        Task { await model.sessionEnded() }
                        return
                    }
                    // Whose words were checked, where, and which: recorded only at a sign-in that is theirs.
                    model.ownChange.wordsChecked(uncertain ? nil : CheckedWords(userId: keys.owner.userId, origin: keys.owner.origin, recoveryVersion: words.version))
                    let model = model
                    dismiss()
                    Task {
                        // Muted until the sign-in has answered: a late 401 from the old session says nothing over it.
                        // A second step that names these words' recovery key is answered with them; any other is the person's.
                        let signedIn = try? await model.signIn(email: keys.email, password: keys.password, by: .change(session), holding: (words.phrase, keys.recovery["wrappingSalt"] as? String ?? ""))
                        model.ownChange.settled()
                        // No sign-in (no connection): the ended session is said now, as it would have been.
                        if signedIn == nil { await model.sessionEnded(refused: session) }
                    }
                }, sessionEnded: { model.sessionLost(ended: $0) })
            }
            .task { await step.prepare() }
        }
    }

    private func reset() {
        let sending: StepSending?
        do { sending = try step.prove() } catch { if !(error is StepUp.Unready) { self.error = ErrorWords.say(error) ?? "" }; return }
        guard let session = SharedKeychain.session else { self.error = ErrorWords.generic; return }
        self.session = session
        pending = true
        error = ""
        let asked = Foreground.shared.stay
        // Raised before the request goes: the rotation ends this session, and another request's 401 can arrive first.
        model.ownChange.begin()
        Task {
            do {
                // The rotation and the sign-in after it, whose second step the new phrase answers. The words are shown
                // whatever follows: the old phrase no longer opens the account, and this is the only time the new one is shown.
                let twoStep = try await step.answer(sending)
                let keys = try await model.rotateKeys(as: session, password: password, twoStep: twoStep)
                made.keys = keys
                uncertain = !keys.certain
                // No session came of it (the sign-in didn't happen, its step did not pass, or nothing confirmed the
                // rotation): the sign-in waits until the words are saved, and their end of the session stays this phone's own.
                signInAfter = keys.user == nil
                // Held too when a session was kept but nothing confirmed the rotation: if it landed after all, that session
                // ends, and "You've been signed out" must not come up over words nobody has saved yet.
                if signInAfter || uncertain { model.ownChange.hold() } else { model.ownChange.ended() }
                check = .made(keys.phrase, version: keys.recoveryVersion, of: keys.owner, in: asked, onlyHere: signInAfter || uncertain,
                              vault: { [model] in model.vault }, gone: { [model] in if let ended = $0 { model.sessionLost(ended: ended) } })
            } catch {
                model.ownChange.ended()
                if let words = await step.failed(error) { self.error = words }
            }
            pending = false
        }
    }
}

/* What a rotation handed back, held by the view: a class, since the recovery key in it is not something SwiftUI state compares. */
@MainActor private final class Made { var keys: Auth.RotatedKeys? }

/*
 * Replacing the sharing keys by a succession: new keys signed by the old ones. People who
 * checked the old words follow the signature; what was shared is sealed again under the new
 * keys. Distinct from Rotate account key, which replaces the master key and the phrase.
 */
struct ReplaceKeysSheet: View {
    @Environment(DriveStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var pending = false
    @State private var error = ""
    @State private var outcome: RotationOutcome?

    var body: some View {
        NavigationStack {
            Form {
                Section {} header: {
                    VStack(alignment: .leading, spacing: Alpine.Space.s2) {
                        Text("Your twelve words change.").foregroundStyle(Alpine.ink)
                        // What the old keys signed no longer verifies, one's own files too (docs/integrity-design.md, "Retired keys").
                        Text("Your files show Unverified afterwards.").foregroundStyle(Alpine.ink)
                    }
                    .font(Theme.Text.callout).textCase(nil)
                }
                if let outcome {
                    Section {
                        Text(outcome.unfinished ? "Done. Some shares aren’t updated yet. HushOS tries again the next time you open it."
                            : outcome.rotated == 1 ? "Done. 1 share was sealed again." : "Done. \(outcome.rotated) shares were sealed again.")
                            .foregroundStyle(Alpine.ink).alpineRow()
                        ForEach(outcome.skipped, id: \.self) { reason in
                            Text(reason).font(Theme.Text.footnote).foregroundStyle(Alpine.danger).alpineRow()
                        }
                    } footer: {
                        if !outcome.skipped.isEmpty { Text("Those shares still open with your old keys until you share again.").foregroundStyle(Alpine.inkMuted) }
                    }
                } else {
                    if !error.isEmpty { Section { Text(error).foregroundStyle(Alpine.danger).alpineRow() } }
                    Section {
                        Button { replace() } label: { Text(pending ? "Replacing…" : "Replace sharing keys").frame(maxWidth: .infinity) }
                            .buttonStyle(PrimaryCapsuleStyle()).disabled(pending)
                            .listRowBackground(Color.clear).listRowInsets(EdgeInsets())
                    }
                }
            }
            .alpineGrouped()
            .navigationTitle("Replace sharing keys")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if outcome != nil {
                    ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
                } else {
                    ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(pending) }
                }
            }
            .interactiveDismissDisabled(pending)
        }
    }

    private func replace() {
        pending = true
        error = ""
        Task {
            do {
                outcome = try await store.vault.replaceSharingKeys()
                await store.refreshSigners()
                await store.refreshSharing()
            } catch {
                if let words = ErrorWords.say(error) { self.error = words }
            }
            pending = false
        }
    }
}

/* Password and DELETE, as on every client; then "Your account is deleted". */
struct DeleteAccountSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(DriveStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var password = ""
    @State private var phrase = ""
    /* What was sent through links into the folders that go with the account and isn't added yet. */
    @State private var asked = AskedLoss()
    @State private var pending = false
    @State private var error = ""
    @State private var step = StepUpModel(.delete)

    var body: some View {
        NavigationStack {
            Form {
                SheetIntro(text: "Every file, earlier version, share and link is deleted. This can’t be undone.")
                if asked.loss?.words(after: asked.before, families: true) != nil {
                    Section { WaitingLossLine(loss: asked.loss, after: asked.before, families: true) { asked.again() }.disabled(pending).alpineRow() }
                }
                if !error.isEmpty { Section { Text(error).foregroundStyle(Alpine.danger).alpineRow() } }
                Section { PasswordField(label: "Password", text: $password, content: nil).alpineRow() }
                Section {
                    TextField("DELETE", text: $phrase).font(.body.monospaced()).textInputAutocapitalization(.characters).autocorrectionDisabled().alpineRow()
                } header: { FieldLabel("Type DELETE to confirm") }
                StepUpSections(step: step, disabled: pending)
                Section {
                    Button { submit() } label: {
                        // Off, it fades to the same quiet fill as every other button, never a washed-out red.
                        Text(pending ? "Deleting…" : asked.endsLinks ? "Turn off links and delete" : "Delete forever")
                            .foregroundStyle(ready ? Alpine.onFill : Theme.offInk).frame(maxWidth: .infinity)
                            .capsuleLabel(Theme.control)
                            .background(ready ? Alpine.dangerFill : Theme.quiet, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(!ready)
                    .listRowBackground(Color.clear).listRowInsets(EdgeInsets())
                }
            }
            .passwordSheet()
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle("Delete account")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
            .task { await step.prepare() }
            .task(id: asked.tries) {
                let turn = asked.tries
                if asked.loss == nil { asked.read(await store.waitingLossOfAccount(), try: turn) }
            }
        }
    }

    /* Once what waits was asked, whatever came of it: the server decides where that isn't known. */
    private var ready: Bool { !pending && !password.isEmpty && phrase == "DELETE" && asked.loss != nil }

    private func submit() {
        let sending: StepSending?
        do { sending = try step.prove() } catch { if !(error is StepUp.Unready) { self.error = ErrorWords.say(error) ?? "" }; return }
        pending = true
        error = ""
        let (told, endLinks) = (asked.told, asked.endsLinks)
        Task {
            do {
                let twoStep = try await step.answer(sending)
                try await Auth.deleteAccount(password: password, twoStep: twoStep, waiting: told, endLinks: endLinks)
                dismiss()
                await model.deleted()
            } catch let refusal as FilesWaiting {
                // The step's answer is used up, as after any refusal.
                _ = await step.failed(refusal)
                asked.refused(refusal)
                // Its plan is over by then, as the server's words say, and is read again.
                if refusal.planStopped {
                    self.error = refusal.says ?? ""
                    store.forgetPlan()
                    store.accountGeneration += 1
                }
            } catch {
                if let words = await step.failed(error) { self.error = words }
            }
            pending = false
        }
    }
}

/* "I’ve saved my kit…" and the button that goes on to the check, as on the web and Android. */
struct SavedCheck: View {
    @Binding var saved: Bool
    let title: String
    let next: () -> Void

    @ViewBuilder var body: some View {
        Section {
            Button { saved.toggle() } label: {
                HStack(alignment: .top, spacing: Alpine.Space.s3) {
                    // Round, as on the sign-up's agree row and iOS's own.
                    Image(systemName: saved ? "checkmark.circle.fill" : "circle").font(.title3).foregroundStyle(saved ? Alpine.primary : Alpine.field)
                    Text("I’ve saved my recovery phrase somewhere private. HushOS can’t recover it for me.").foregroundStyle(Alpine.ink).frame(maxWidth: .infinity, alignment: .leading)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(saved ? .isSelected : [])
            .alpineRow()
            .listRowSeparator(.hidden)
        }
        // Its own section: in the tick's, the clear button row took the card's rounded foot and left the tick's cut off.
        Section {
            Button(action: next) { Text(title).frame(maxWidth: .infinity) }
                .buttonStyle(PrimaryCapsuleStyle()).disabled(!saved)
                .listRowBackground(Color.clear).listRowInsets(EdgeInsets()).listRowSeparator(.hidden)
        }
    }
}

/*
 * Check you saved it (apps/web components/account/recovery-phrase.tsx CheckWords): three words picked
 * back out of the kit, each among two other words of the same phrase; Finish marks the phrase
 * saved on the server. A wrong pick says which word it isn't.
 */
struct CheckWordsView: View {
    /* Recorded as saved under their own session. With none (Rotate account key, before the sign-in that follows), Finish only checks the words. */
    let words: OwnPhrase
    let done: () -> Void
    /* The words' session ended under the check, where nothing else would notice (a first kit stands in for the drive). */
    var sessionEnded: ((SharedKeychain.Session) -> Void)? = nil
    @Environment(\.dismiss) private var back
    @State private var questions: [RecoveryCheck.Question] = []
    @State private var picks: [Int: String] = [:]
    @State private var pending = false
    @State private var error = ""

    private var list: [String] { words.phrase.split(whereSeparator: \.isWhitespace).map(String.init) }
    private func right(_ position: Int) -> Bool { picks[position] == list[position - 1] }

    var body: some View {
        List {
            if !error.isEmpty { Section { Text(error).foregroundStyle(Alpine.danger).alpineRow() } }
            ForEach(questions, id: \.position) { question in
                let pick = picks[question.position]
                let wrong = pick != nil && !right(question.position)
                Section {
                    HStack(spacing: 4) {
                        ForEach(question.options, id: \.self) { word in
                            let chosen = pick == word
                            Button { picks[question.position] = word } label: {
                                Text(word).font(.body.monospaced().weight(chosen ? .semibold : .regular))
                                    .foregroundStyle(chosen ? (wrong ? Alpine.danger : Alpine.primary) : Alpine.ink)
                                    .lineLimit(1).minimumScaleFactor(0.7)
                                    .frame(maxWidth: .infinity, minHeight: 40)
                                    .background(chosen ? (wrong ? Alpine.dangerSoft : Alpine.surface) : Color.clear, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                                    .overlay {
                                        if chosen { RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(wrong ? Alpine.danger : Alpine.primary, lineWidth: 1) }
                                    }
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityAddTraits(chosen ? .isSelected : [])
                        }
                    }
                    .padding(4)
                    .background(Alpine.ground, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .alpineRow()
                    if wrong {
                        Text("That isn’t word \(question.position). Look at your kit again.").font(Theme.Text.footnote).foregroundStyle(Alpine.danger).alpineRow()
                    }
                } header: {
                    FieldLabel("Word \(question.position)")
                }
            }
            Section {
                Button(action: finish) { Text(pending ? "Saving…" : "Finish").frame(maxWidth: .infinity) }
                    .buttonStyle(PrimaryCapsuleStyle())
                    .disabled(pending || questions.isEmpty || !questions.allSatisfy { right($0.position) })
                    .listRowBackground(Color.clear).listRowInsets(EdgeInsets()).listRowSeparator(.hidden)
                Button("Show my words again") { back() }
                    .font(Theme.Text.callout.weight(.semibold)).foregroundStyle(Alpine.primary)
                    .frame(maxWidth: .infinity, minHeight: Theme.control).listRowBackground(Color.clear).listRowSeparator(.hidden)
            }
        }
        .listStyle(.insetGrouped)
        .alpineGrouped()
        .navigationTitle("Check you saved it")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear { if questions.isEmpty { questions = RecoveryCheck.questions(list) } }
    }

    private func finish() {
        guard let session = words.session else { done(); return }
        pending = true
        error = ""
        Task {
            do {
                try await Auth.confirmRecovery(recoveryVersion: words.version, as: session)
                done()
            } catch AuthError.sessionEnded where sessionEnded != nil {
                // Every retry would fail the same way: the caller goes back to sign-in (the words still waiting).
                sessionEnded?(session)
            } catch {
                self.error = "Couldn’t record that. Check your connection and try again."
            }
            pending = false
        }
    }
}

/*
 * Privacy policy and Terms, as the sign-in screen shows them before an account exists:
 * the server's own pages (hushos.com's for the hosted service), in Safari inside the app.
 */
struct PolicyLinks: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        HStack(spacing: Alpine.Space.s4) {
            Button("Privacy policy") { if let url = Auth.privacyURL(origin: model.origin) { Self.present(url) } }
            Button("Terms") { if let url = Auth.termsURL(origin: model.origin) { Self.present(url) } }
        }
        .font(Theme.Text.footnote.weight(.semibold)).foregroundStyle(Alpine.inkMuted)
        .buttonStyle(.plain)
        .frame(minHeight: Theme.control)
    }

    /* One of the signed-in server's own pages (Auth.privacyURL and the rest). */
    @MainActor static func open(_ url: URL?) { if let url { present(url) } }

    @MainActor static func present(_ url: URL) {
        guard url.scheme == "https" || url.scheme == "http" else { return }
        let safari = SFSafariViewController(url: url)
        safari.preferredControlTintColor = UIColor(Alpine.primary)
        TextPrompt.topController()?.present(safari, animated: true)
    }
}

extension View {
    func signOutQuestion(_ asked: Binding<Bool>, model: AppModel, store: DriveStore) -> some View {
        alert("Sign out of HushOS?", isPresented: asked) {
            Button("Cancel", role: .cancel) {}
            Button("Sign out", role: .destructive) { Task { await model.signOut() } }
        } message: {
            // Signing out removes the kept copies, and what is nowhere else yet: said when there are some, of kept ones also when that can't be told.
            let lost = asked.wrappedValue ? ShareHandoff.lostWords(store.unsentFiles) : nil
            Text("You’ll need your email and password to get back in." + (Offline.isKnown() && Offline.entries().isEmpty && store.unopened.isEmpty ? "" : " Files kept on this iPhone are removed.")
                + (lost.map { "\n" + $0 } ?? ""))
        }
    }
}
