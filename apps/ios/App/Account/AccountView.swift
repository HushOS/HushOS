import HushOSKit
import SafariServices
import SwiftUI
import UIKit

/*
 * Account (DESIGN.md), its own tab by the user's call:
 * who is signed in, the plan with what fills the space, Trash, sign-in and
 * recovery, Advanced for the rare and heavy things, and Sign out last, away from
 * Delete. The app sells nothing and never points to where plans are bought
 * (App Review 3.1.3(f)): it shows the plan's name and storage, and the ways to
 * make room are Empty Trash and Remove earlier versions. A family member whose
 * files draw from the family's pool sees the family's plan and the pool's
 * figures (PlanDisplay, docs/families-shared-pool.md 9).
 */
struct AccountView: View {
    @Environment(AppModel.self) private var model
    @Environment(DriveStore.self) private var store
    /* Kept by the store, loaded once the drive opened, so these are there when Account first shows. */
    private var allowance: StorageAllowance? { store.accountAllowance }
    private var billing: BillingSummary? { store.accountBilling }
    private var breakdown: StorageBreakdown? { store.accountBreakdown }
    @State private var changingPassword = false
    @State private var showingPhrase = false
    @State private var showingPeople = false
    @State private var showingWords = false
    /* Advanced, folded away until its row is pressed, and the sheets its rows open. */
    @State private var advancedOpen = false
    @State private var resetting = false
    @State private var replacing = false
    @State private var deleting = false
    @State private var signingOut = false
    @State private var showingTrash = false
    @State private var showingDevices = false
    @State private var notifications = NotificationSettings()
    /* Two-step sign-in, where this server offers it: its row says On or Off. Nil until it answers, and on a server that has it off. */
    private var twoStep: TwoStepStatus? { store.accountTwoStep }
    @Environment(\.scenePhase) private var scenePhase
    /* Account has finished appearing: a link may push onto its stack. */
    @State private var onScreen = false

    /* A family pushed by the app (a join just finished), as Account's own Families row pushes it. */
    /*
     * Account's stack, as values: a family the app opens (a join just finished) goes in as the same
     * FamilyRoute its row pushes, so a folder pushed from it stacks above it and Back returns to it.
     * A view-based destination beside value links popped the family page when a folder was pushed.
     */
    @State private var path = NavigationPath()

    private func openFamily(_ route: FamilyRoute?) {
        guard onScreen, case .settings? = route, let route else { return }
        store.familyToOpen = nil
        path.append(route)
    }

    /* A tapped security notice: Devices, pushed once Account is on screen. */
    private func openDevices(_ target: PushOpening?) {
        guard onScreen, target == .devices else { return }
        PhonePush.shared.opening = nil
        showingDevices = true
    }

    private func openTrash(_ link: AppLink?) {
        guard onScreen, link == .trash else { return }
        store.route = nil
        showingTrash = true
    }

    var body: some View {
        NavigationStack(path: $path) {
            List {
                // Who is signed in, as the first row (iOS Settings' account row, Android's AccountScreen): a tap edits the name.
                Section {
                    Button { editName() } label: { profile }.alpineRow()
                } header: {
                    if store.offline { OfflineCapsule().textCase(nil).listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: Alpine.Space.s3, trailing: 0)) }
                }
                Section {
                    NavigationLink { PlansView(allowance: allowance, billing: billing, breakdown: breakdown) { await load() }.environment(store) } label: { planCard }
                        .alpineRow()
                    NavigationLink { TrashView().environment(store) } label: {
                        row("trash", "Trash", trashSummary)
                    }
                    .alpineRow()
                } header: {
                    SectionTitle("Plan and storage")
                }
                FamiliesSection()
                NotificationsSection(model: notifications)
                Section {
                    Button { changingPassword = true } label: { row("key", "Change password", nil, chevron: true) }.alpineRow()
                    if let twoStep {
                        NavigationLink { TwoStepView().environment(store).environment(model).onDisappear { Task { await loadTwoStep() } } } label: {
                            row("lock.shield", "Two-step sign-in", twoStep.on ? "On" : "Off")
                        }
                        .alpineRow()
                    }
                    Button { showingPhrase = true } label: { row("scroll", "Recovery phrase", nil, chevron: true) }.alpineRow()
                    NavigationLink { DevicesView().environment(store) } label: {
                        row("laptopcomputer.and.iphone", "Devices", nil)
                    }
                    .alpineRow()
                    Button { showingPeople = true } label: { row("person.2", "Contacts", nil, chevron: true) }.alpineRow()
                    Button { showingWords = true } label: { row("person.text.rectangle", "Your twelve words", "Read these to someone checking it’s you", chevron: true) }.alpineRow()
                } header: {
                    SectionTitle("Sign-in and recovery")
                }
                // Folded away, as on the web: the row opens the rest in place, and its chevron turns. Closed until pressed.
                Section {
                    Button { withAnimation { advancedOpen.toggle() } } label: {
                        HStack(spacing: Alpine.Space.s3) {
                            SettingsGlyph(symbol: "gearshape.2", muted: true)
                            Text("Advanced").foregroundStyle(Alpine.ink)
                            Spacer(minLength: 0)
                            Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(Alpine.inkMuted)
                                .rotationEffect(.degrees(advancedOpen ? 90 : 0))
                        }
                        .contentShape(Rectangle())
                    }
                    .alpineRow()
                    .accessibilityValue(advancedOpen ? "Expanded" : "Collapsed")
                }
                if advancedOpen { AdvancedSections(resetting: $resetting, replacing: $replacing, deleting: $deleting) }
                Section {
                    Button { open(Auth.privacyURL(origin: model.origin)) } label: { row("hand.raised", "Privacy policy", nil, external: true) }.alpineRow()
                    Button { open(Auth.termsURL(origin: model.origin)) } label: { row("doc.text", "Terms", nil, external: true) }.alpineRow()
                } header: {
                    SectionTitle("About")
                }
                Section {
                    Button("Sign out", role: .destructive) { signingOut = true }.foregroundStyle(Alpine.danger).alpineRow()
                } footer: {
                    Text("HushOS \(Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "")")
                        .frame(maxWidth: .infinity, alignment: .center)
                }
            }
            .listStyle(.insetGrouped)
            .alpineGrouped()
            .listSectionSpacing(Alpine.Space.s4)
            .navigationTitle("Account")
            .screenChrome(title: "Account", root: true)
            .navigationDestination(isPresented: $showingTrash) { TrashView().environment(store) }
            .navigationDestination(isPresented: $showingDevices) { DevicesView().environment(store) }
            // A family's settings, pushed by value and declared at the stack's root (FamilyRoute).
            .familyDestinations(store: store) { path = NavigationPath() }
            .sheet(isPresented: $changingPassword) { ChangePasswordSheet().environment(store) }
            .sheet(isPresented: $showingPhrase) { RecoveryPhraseSheet().environment(store) }
            .sheet(isPresented: $showingPeople) { PeopleView().environment(store) }
            #if DEBUG
            // Evidence runs: -HushOSPeople YES opens Contacts (DebugStart).
            .task { if DebugStart.people { showingPeople = true } }
            #endif
            .sheet(isPresented: $showingWords) { OwnWordsSheet().environment(store) }
            .sheet(isPresented: $resetting) { ResetKeysSheet().environment(store).environment(model) }
            .sheet(isPresented: $replacing) { ReplaceKeysSheet().environment(store).environment(model) }
            .sheet(isPresented: $deleting) { DeleteAccountSheet().environment(store).environment(model) }
            .alert("Sign out of HushOS?", isPresented: $signingOut) {
                Button("Cancel", role: .cancel) {}
                Button("Sign out", role: .destructive) { Task { await model.signOut() } }
            } message: {
                // Signing out removes the kept copies; say so only when there are some.
                Text("You’ll need your email and password to get back in." + (Offline.entries().isEmpty ? "" : " Files kept on this iPhone are removed."))
            }
            // A link to the Trash pushes it once Account has finished appearing, as a tap would (Appeared.swift).
            .onFinishedAppearing { onScreen = true }
            .onChange(of: store.route, initial: true) { _, link in openTrash(link) }
            .onChange(of: onScreen) { _, _ in openTrash(store.route); openFamily(store.familyToOpen); openDevices(PhonePush.shared.opening) }
            .onChange(of: PhonePush.shared.opening, initial: true) { _, target in openDevices(target) }
            // Notifications: read on appearing and whenever HushOS comes back (from Settings, the switch follows what iOS allows).
            .task(id: scenePhase) { if scenePhase == .active { await notifications.load() } }
            // Requests from another device to confirm it's you: looked for every five seconds while Account (Devices
            // included) is on screen and the app is in front. Nothing looks in the background.
            .task(id: scenePhase) {
                while scenePhase == .active, !Task.isCancelled {
                    await ApprovalInbox.shared.load()
                    try? await Task.sleep(for: .seconds(5))
                }
            }
            // The app's own ask turned notifications on: the switch reads again.
            .onChange(of: PhonePush.shared.changed) { _, _ in Task { await notifications.load() } }
            .onChange(of: store.familyToOpen, initial: true) { _, route in openFamily(route) }
            .refreshable {
                await load()
                await store.refreshFamilies()
            }
            .task {
                await store.refreshTrash()
                await load()
                await store.refreshFamilies()
            }
            // Left a family: its pool and plan stop showing here.
            .onChange(of: store.accountGeneration) { _, _ in Task { await load() } }
        }
    }

    private func load() async { await store.loadAccount() }

    private func loadTwoStep() async { await store.loadTwoStep() }

    /* Avatar, name and email, with the chevron that says the row opens something (the name). */
    private var profile: some View {
        HStack(spacing: Alpine.Space.s3) {
            PersonAvatar(name: model.user?.name.isEmpty == false ? model.user!.name : (model.user?.email ?? ""), seed: model.user?.id ?? "", size: 52)
            VStack(alignment: .leading, spacing: 2) {
                Text(model.user.map { $0.name.isEmpty ? "Signed in" : $0.name } ?? "Signed in").font(Theme.Text.headline).foregroundStyle(Alpine.ink)
                if let email = model.user?.email, !email.isEmpty {
                    Text(email).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted).lineLimit(1).truncationMode(.middle)
                }
            }
            Spacer(minLength: 0)
            Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(Alpine.inkMuted).accessibilityHidden(true)
        }
        .padding(.vertical, Alpine.Space.s2)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityHint("Edit name")
    }

    private var plan: PlanDisplay { PlanDisplay(allowance: allowance, billing: billing) }

    /* The plan at a glance: its name, how full, when it renews or whose it is. The breakdown is one tap in. */
    private var planCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .firstTextBaseline) {
                Text(plan.name).font(Theme.Text.headline).foregroundStyle(Alpine.ink)
                Spacer()
                if let allowance {
                    Text("\(formatSpace(allowance.used)) of \(formatQuota(allowance.quota))").font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted)
                }
            }
            StorageMeter(used: allowance?.used ?? 0, quota: allowance?.quota ?? 1, simple: true, height: 6)
            if let planLine { Text(planLine).font(Theme.Text.footnote).foregroundStyle(plan.lineColour) }
        }
        .padding(.vertical, Alpine.Space.s1)
    }

    /* When it renews or whose it is; none for a plan with nothing to say (Free). */
    private var planLine: String? {
        if let source = plan.source { return source }
        if let lapsed = plan.lapsed { return lapsed.line }
        guard let subscription = plan.subscription else { return nil }
        if subscription.status == "past_due" { return "Payment overdue" }
        let date = parseDate(subscription.currentPeriodEnd).map { $0.formatted(.dateTime.day().month(.abbreviated).locale(.dayMonth)) } ?? ""
        return "\(subscription.cancelAtPeriodEnd ? "Ends" : "Renews") \(date)"
    }

    private var trashSummary: String {
        // Beside the family folders' Trash, which isn't read here: My files' count or "Empty" would speak for both.
        // Neither does it speak before this phone knows whether there is a family, nor before My files' Trash was read.
        if store.trashFamily != nil || store.familiesServed == nil || store.trashes[.mine]?.loaded != true { return "Items stay 30 days" }
        let number = store.trashes[.mine]?.list.count ?? 0
        guard number > 0 else { return "Empty · items stay 30 days" }
        let count = number == 1 ? "1 item" : "\(number) items"
        let size = store.trash.compactMap(\.item.size).reduce(0, +)
        return size > 0 ? "\(count) · \(formatBytes(Int64(size))) · removed after 30 days" : "\(count) · removed after 30 days"
    }


    private func open(_ url: URL?) { if let url { PolicyLinks.present(url) } }

    private func row(_ symbol: String, _ title: String, _ detail: String?, chevron: Bool = false, muted: Bool = false, external: Bool = false) -> some View {
        HStack(spacing: Alpine.Space.s3) {
            SettingsGlyph(symbol: symbol, muted: muted)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).foregroundStyle(Alpine.ink)
                if let detail { Text(detail).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted) }
            }
            Spacer(minLength: 0)
            if chevron { Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(Alpine.inkMuted) }
            if external { Image(systemName: "arrow.up.right").font(.footnote.weight(.semibold)).foregroundStyle(Alpine.inkMuted) }
        }
        .contentShape(Rectangle())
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
    /* The plan's line: the danger colour while a payment is overdue or failed, ink while paused. */
    var lineColour: Color {
        if subscription?.status == "past_due" || lapsed?.paused == false { return Alpine.danger }
        return lapsed != nil ? Alpine.ink : Alpine.inkMuted
    }
}

/* What fills the space, not just a bar: trash and earlier versions are their own lines with a way to clear them. */
struct PlansView: View {
    @Environment(DriveStore.self) private var store
    let allowance: StorageAllowance?
    let billing: BillingSummary?
    let breakdown: StorageBreakdown?
    let reload: () async -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var removing = false
    @State private var working = false

    private var versions: Int64 { Int64(breakdown?.supersededBytes ?? "0") ?? 0 }
    private var trash: Int64 { Int64(breakdown?.trashBytes ?? "0") ?? 0 }
    private var used: Int64 { allowance?.used ?? 0 }
    private var plan: PlanDisplay { PlanDisplay(allowance: allowance, billing: billing) }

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
                    StorageMeter(used: used, quota: allowance?.quota ?? 1, versions: versions, trash: trash, simple: plan.family != nil).padding(.horizontal, Alpine.Space.s1)
                }
                .textCase(nil)
                .listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: Alpine.Space.s2, trailing: 0))
            }
            Section {
                // No Files row in a pool: the rest is everyone's (the family folders and each member's
                // own files), and this person's exact bytes taken off a rounded total mean nothing.
                if plan.family == nil {
                    line(Alpine.primary, "Files", nil, trailing: Text(formatSpace(max(0, used - versions - trash))))
                }
                HStack {
                    swatch(Alpine.primary.opacity(0.45))
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Earlier versions").foregroundStyle(Alpine.ink)
                        let count = breakdown?.supersededVersions ?? 0
                        Text(count == 0 ? "None" : count == 1 ? "1 earlier version" : "\(count) earlier versions").font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted)
                    }
                    Spacer()
                    if versions > 0 {
                        Button(working ? "Removing…" : "Remove · \(formatSpace(versions))") { removing = true }
                            .font(Theme.Text.callout.weight(.semibold)).foregroundStyle(Alpine.primary).buttonStyle(.borderless).disabled(working)
                    } else {
                        Text("0 GB").font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted)
                    }
                }
                .alpineRow()
                NavigationLink { TrashView().environment(store) } label: {
                    HStack { swatch(Alpine.inkMuted); Text(plan.family == nil ? "Trash" : "Your trash").foregroundStyle(Alpine.ink); Spacer(); Text(formatSpace(trash)).foregroundStyle(Alpine.inkMuted) }
                }
                .alpineRow()
            } footer: {
                if let family = plan.family {
                    Text("Shared with \(family), in whole GB. Trash and earlier versions count too. Trash empties itself after 30 days.")
                } else {
                    Text("Trash and earlier versions count too. Trash empties itself after 30 days.")
                }
            }
            Section {
                if let source = plan.source {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(plan.name).font(Theme.Text.headline).foregroundStyle(Alpine.ink)
                        Text("\(source) · \(formatQuota(allowance?.quota ?? 0))").font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted)
                    }
                    .alpineRow()
                } else if let subscription = plan.subscription {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(subscription.productName).font(Theme.Text.headline).foregroundStyle(Alpine.ink)
                        Text(planDetail(subscription)).font(Theme.Text.footnote).foregroundStyle(plan.lineColour)
                    }
                    .alpineRow()
                } else {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Free").font(Theme.Text.headline).foregroundStyle(Alpine.ink)
                        Text([formatQuota(allowance?.quota ?? 0), plan.lapsed?.line].compactMap { $0 }.joined(separator: " · ")).font(Theme.Text.footnote).foregroundStyle(plan.lineColour)
                    }
                    .alpineRow()
                }
            } header: {
                SectionTitle("Your plan")
            } footer: {
                // Said, never linked: the app holds no way to where plans are paid for (App Review 3.1.3(f)).
                if let lapsed = plan.lapsed { Text("\(lapsed.room) Nothing is deleted, but uploads pause while you’re over it.") }
            }
        }
        .listStyle(.insetGrouped)
        .alpineGrouped()
        .navigationTitle("Plan and storage")
        .screenChrome(title: "Plan and storage")
        .alert("Remove earlier versions?", isPresented: $removing) {
            Button("Cancel", role: .cancel) {}
            Button("Remove", role: .destructive) { removeVersions() }
        } message: {
            Text("The \(formatSpace(versions)) of earlier versions is deleted and can’t be restored.")
        }
        .refreshable { await reload() }
    }

    private func planDetail(_ subscription: BillingSubscription) -> String {
        let quota = Int64(subscription.quotaBytes).map(formatQuota) ?? ""
        if subscription.status == "past_due" { return "\(quota) · payment overdue" }
        let date = parseDate(subscription.currentPeriodEnd).map { $0.formatted(.dateTime.day().month(.abbreviated).locale(.dayMonth)) } ?? ""
        return "\(quota) · \(subscription.cancelAtPeriodEnd ? "ends" : "renews") \(date)"
    }

    private func swatch(_ colour: Color) -> some View { Circle().fill(colour).frame(width: 10, height: 10).accessibilityHidden(true) }

    private func line(_ colour: Color, _ title: String, _ detail: String?, trailing: Text) -> some View {
        HStack { swatch(colour); Text(title).foregroundStyle(Alpine.ink); Spacer(); trailing.foregroundStyle(Alpine.inkMuted) }.alpineRow()
    }

    private func removeVersions() {
        working = true
        let freed = versions
        let count = breakdown?.supersededVersions ?? 0
        Task {
            if await store.discardEarlierVersions() {
                store.notify("Removed \(count == 1 ? "1 earlier version" : "\(count) earlier versions") · \(formatSpace(freed)) freed")
            }
            await reload()
            working = false
        }
    }
}

/*
 * Not enough room, when an upload doesn't fit: Empty trash or Remove earlier versions,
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

    private var waiting: [TransferRowModel] { rows.filter(\.noRoom) }
    private var versions: Int64 { Int64(breakdown?.supersededBytes ?? "0") ?? 0 }
    private var trash: Int64 { Int64(breakdown?.trashBytes ?? "0") ?? 0 }

    var body: some View {
        NavigationStack {
            List {
                Section {} header: {
                    Text(explanation).font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted).textCase(nil)
                }
                Section {
                    if trash > 0 {
                        Button { free("trash") } label: { option("trash", "Empty trash", busy == "trash" ? "Emptying…" : "Frees \(formatSpace(trash))") }
                            .disabled(busy != nil).alpineRow()
                    }
                    if versions > 0 {
                        Button { free("versions") } label: { option("clock.arrow.circlepath", "Remove earlier versions", busy == "versions" ? "Removing…" : "Frees \(formatSpace(versions))") }
                            .disabled(busy != nil).alpineRow()
                    }
                } footer: {
                    if trash == 0 && versions == 0 && breakdown != nil {
                        Text("Move files you don’t need to the Trash, empty it, then try again.")
                    }
                }
            }
            .listStyle(.insetGrouped)
            .alpineGrouped()
            .navigationTitle("Not enough room")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Not now") { dismiss() } } }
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
        let needed = waiting.compactMap(\.size).reduce(0, +)
        let what = waiting.count == 1 ? "“\(waiting[0].name)”" : waiting.isEmpty ? "This upload" : "These \(waiting.count) files"
        let needs = needed > 0 ? " need\(waiting.count == 1 ? "s" : "") \(formatSpace(needed))," : " doesn’t fit, "
        // A plan whose payment failed, or that is paused, is why the room is Free's: said first (never while pooled).
        let lapsed = allowance.flatMap { PlanDisplay(allowance: $0, billing: billing).lapsed }.map { $0.room + " " } ?? ""
        return "\(lapsed)\(what)\(needs) and \(free) is free. Trash and earlier versions count too."
    }

    private func option(_ symbol: String, _ title: String, _ detail: String) -> some View {
        HStack(spacing: Alpine.Space.s3) {
            Image(systemName: symbol).foregroundStyle(Alpine.ink).frame(width: 24)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).foregroundStyle(Alpine.ink)
                Text(detail).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted)
            }
            Spacer()
        }
        .contentShape(Rectangle())
    }

    /* Frees the space, then sends what didn't fit again. */
    private func free(_ what: String) {
        busy = what
        Task {
            let ok: Bool
            if what == "trash" {
                await store.emptyTrash()
                ok = true
            } else {
                ok = await store.discardEarlierVersions()
            }
            busy = nil
            guard ok else { return }
            for row in waiting {
                if let id = row.queuedId { BackgroundTransfers.shared.retry(id) } else if let id = row.foregroundId { store.retry(id) }
            }
            let names = waiting.count == 1 ? "“\(waiting[0].name)”" : "\(waiting.count) files"
            store.notify((what == "trash" ? "Trash emptied" : "Earlier versions removed") + (waiting.isEmpty ? "" : " · uploading \(names) again"))
            dismiss()
        }
    }
}

/* MARK: Advanced */

/* The rare, heavy things: replacing sharing keys, rotating the account key, the account ID support may ask for, the server, and deleting the account. */
/* Advanced's rows, shown in Account's list under its row while that is open. The sheets they open are Account's. */
struct AdvancedSections: View {
    @Environment(AppModel.self) private var model
    @Environment(DriveStore.self) private var store
    @Binding var resetting: Bool
    @Binding var replacing: Bool
    @Binding var deleting: Bool

    var body: some View {
        Group {
            Section {
                Button { replacing = true } label: {
                    HStack(spacing: Alpine.Space.s3) {
                        SettingsGlyph(symbol: "key")
                        Text("Replace sharing keys").foregroundStyle(Alpine.ink)
                        Spacer()
                        Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(Alpine.inkMuted)
                    }
                    .contentShape(Rectangle())
                }
                .alpineRow()
            }
            Section {
                Button { resetting = true } label: {
                    HStack(spacing: Alpine.Space.s3) {
                        SettingsGlyph(symbol: "exclamationmark.shield")
                        Text("Rotate account key").foregroundStyle(Alpine.ink)
                        Spacer()
                        Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(Alpine.inkMuted)
                    }
                    .contentShape(Rectangle())
                }
                .alpineRow()
            }
            Section {
                if let id = model.user?.id {
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Account ID").foregroundStyle(Alpine.ink)
                            Text(id).font(.footnote.monospaced()).foregroundStyle(Alpine.inkMuted).lineLimit(1).truncationMode(.middle)
                        }
                        Spacer()
                        Button("Copy") {
                            // This phone only, and gone in two minutes: not Universal Clipboard, not every app that reads the board later.
                            UIPasteboard.general.setItems([["public.utf8-plain-text": id]], options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(120)])
                            store.notify("Account ID copied")
                        }
                        .font(Theme.Text.callout.weight(.semibold)).foregroundStyle(Alpine.primary).buttonStyle(.borderless)
                    }
                    .alpineRow()
                }
                // The server this account signed in to; changed from sign-in, shown here read-only.
                NavigationLink { SelfHostingView(readOnly: true) } label: {
                    HStack(spacing: Alpine.Space.s3) {
                        SettingsGlyph(symbol: "server.rack", muted: true)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Server address").foregroundStyle(Alpine.ink)
                            Text(model.selfHostedName.map { "\($0) · self-hosted" } ?? (URL(string: model.origin)?.host() ?? model.origin))
                                .font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted)
                        }
                    }
                }
                .alpineRow()
            } header: {
                SectionTitle("About this account")
            }
            BackgroundAccessSection()
            Section {
                Button("Delete account", role: .destructive) { deleting = true }.foregroundStyle(Alpine.danger).alpineRow()
            }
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
                    Text("Your other devices will be signed out.").font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted)
                        .listRowBackground(Color.clear).listRowInsets(EdgeInsets(top: 0, leading: Alpine.Space.s4, bottom: 0, trailing: Alpine.Space.s4))
                        .listRowSeparator(.hidden)
                    Button { submit() } label: { Text(pending ? "Changing…" : "Change password").frame(maxWidth: .infinity) }
                        .buttonStyle(PrimaryCapsuleStyle())
                        .disabled(pending || current.isEmpty || SignupRules.password(new) != nil || new != confirm)
                        .listRowBackground(Color.clear).listRowInsets(EdgeInsets())
                }
            }
            .alpineGrouped()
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
    /* A new password typed only once: Show and Hide are written out, and the label has the room to stay on one line. */
    var once = false
    var wrong = false
    var focused: Binding<Bool>? = nil
    var submit: (() -> Void)? = nil
    @Environment(\.dynamicTypeSize) private var size

    var body: some View {
        let field = RevealingSecureField(label: label, placeholder: "Required", text: $text, content: content, focused: focused, submit: submit, says: once)
        if once, size.isAccessibilitySize {
            VStack(alignment: .leading) { Text(label).foregroundStyle(wrong ? Alpine.danger : Alpine.ink); field }
        } else {
            HStack {
                Text(label).foregroundStyle(wrong ? Alpine.danger : Alpine.ink).frame(width: once ? nil : 90, alignment: .leading)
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
                    Section { PhraseGrid(phrase: phrase).padding(.vertical, Alpine.Space.s2).alpineRow() }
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
                    Section {} header: {
                        VStack(alignment: .leading, spacing: Alpine.Space.s2) {
                            Text("Your recovery phrase is replaced, and your other devices are signed out.").foregroundStyle(Alpine.ink)
                        }
                        .font(Theme.Text.callout).textCase(nil)
                    }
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
            .alpineGrouped()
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
                    }
                    .font(Theme.Text.callout).textCase(nil)
                }
                if let outcome {
                    Section {
                        Text(outcome.rotated == 1 ? "Done. 1 share was sealed again." : "Done. \(outcome.rotated) shares were sealed again.").foregroundStyle(Alpine.ink).alpineRow()
                        ForEach(outcome.skipped, id: \.self) { reason in
                            Text(reason).font(Theme.Text.footnote).foregroundStyle(Alpine.danger).alpineRow()
                        }
                    } footer: {
                        if !outcome.skipped.isEmpty { Text("Those shares still open with your old keys until you share again.") }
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
    @Environment(\.dismiss) private var dismiss
    @State private var password = ""
    @State private var phrase = ""
    @State private var pending = false
    @State private var error = ""
    @State private var step = StepUpModel(.delete)

    var body: some View {
        NavigationStack {
            Form {
                Section {} header: {
                    Text("Every file, earlier version, share and link is deleted. This can’t be undone.")
                        .font(Theme.Text.callout).foregroundStyle(Alpine.ink).textCase(nil)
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
                        let ready = !pending && !password.isEmpty && phrase == "DELETE"
                        Text(pending ? "Deleting…" : "Delete forever").font(.body.weight(.semibold))
                            .foregroundStyle(ready ? Alpine.onFill : Alpine.inkMuted).frame(maxWidth: .infinity, minHeight: Theme.control)
                            .background(ready ? Alpine.dangerFill : Alpine.ink.opacity(0.08), in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(pending || password.isEmpty || phrase != "DELETE")
                    .listRowBackground(Color.clear).listRowInsets(EdgeInsets())
                }
            }
            .alpineGrouped()
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle("Delete account")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
            .task { await step.prepare() }
        }
    }

    private func submit() {
        let sending: StepSending?
        do { sending = try step.prove() } catch { if !(error is StepUp.Unready) { self.error = ErrorWords.say(error) ?? "" }; return }
        pending = true
        error = ""
        Task {
            do {
                let twoStep = try await step.answer(sending)
                try await Auth.deleteAccount(password: password, twoStep: twoStep)
                dismiss()
                await model.deleted()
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

    @MainActor static func present(_ url: URL) {
        guard url.scheme == "https" || url.scheme == "http" else { return }
        let safari = SFSafariViewController(url: url)
        safari.preferredControlTintColor = UIColor(Alpine.primary)
        TextPrompt.topController()?.present(safari, animated: true)
    }
}
