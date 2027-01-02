import HushOSKit
import SwiftUI
import UIKit

/*
 * Home, Files, Shared and Settings, then search as its own tab (the iOS 26 search
 * role, drawn apart at the end of the bar as the board has it). Where the server has Photos
 * switched on, Photos has a tab and Settings is behind the person's picture on Home; else
 * Settings is a tab. It keeps Trash. Links that open the app
 * land here: the right tab, then the folder, file, share or page they name.
 */
enum MainTab: Hashable { case home, files, photos, shared, settings, search }

struct MainView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @State private var devicesAsked = false
    @State private var store: DriveStore?
    @State private var tab: MainTab = .home
    /* Settings is wanted on Home, once Home is on screen. */
    @State private var settingsAsked = false
    @State private var showingTransfers = false
    @State private var makingRoom = false
    @State private var searchQuery = ""
    @State private var webOnly = false
    /* A mailed family invitation opened from its link: the invitation, then joining, in a sheet. */
    @State private var invitation: InvitationLink?
    /*
     * The first tab has finished appearing (Appeared.swift). What opened the app (a link, a notification, a quick
     * action) waits for it: a tab changed to while the tabs themselves were still appearing was laid out without
     * its safe area, its title over the status bar, and a folder pushed there crashed the app.
     */
    @State private var appeared = false
    /* The window's width, which decides between Info as a sheet or a column beside the list. */
    @State private var width: CGFloat = 0
    private var roomBeside: Bool { RoomBeside.info(width: width, regularHeight: verticalSizeClass == .regular) }
    private var sidebar: Bool { RoomBeside.sidebar(regularWidth: horizontalSizeClass == .regular, regularHeight: verticalSizeClass == .regular) }

    /* The background queue's records and this session's transfers, as rows. */
    private func rows(_ store: DriveStore) -> [TransferRowModel] {
        TransferRowModel.rows(queued: BackgroundTransfers.shared.records, foreground: store.transfers)
    }

    /* Transfers sit in the tab bar's accessory, like a player's now playing: one line, the list a tap away. */
    @ViewBuilder private func withTransfersAccessory(_ store: DriveStore, _ tabs: some View) -> some View {
        if #available(iOS 26.1, *) {
            let transfers = rows(store)
            tabs.tabViewBottomAccessory(isEnabled: !transfers.isEmpty) {
                Button { showingTransfers = true } label: { TransfersAccessoryBar(rows: transfers, offline: store.offline) }
                    .buttonStyle(.plain)
            }
        } else {
            // iOS 26.0 cannot hide the accessory: the same line floats in the same place.
            tabs.overlay(alignment: .bottom) {
                let transfers = rows(store)
                if !transfers.isEmpty {
                    Button { showingTransfers = true } label: { TransfersAccessoryBar(rows: transfers, offline: store.offline) }
                        .buttonStyle(.plain).frame(height: 48)
                        .glassEffect(.regular.interactive(), in: .capsule)
                        .padding(.horizontal, Alpine.Space.s4).padding(.bottom, 76)
                }
            }
        }
    }

    /* This version is no longer served (AppUpdate), and `UpdateView` stands in the tabs' place. */
    @State private var updating = false
    private var updateOwed: Bool { model.vault.map { UpdateOwed.shared.of($0.api.session.origin) } ?? false }

    /*
     * Whether the tabs may go now: with them goes whatever they show over themselves (an editor's unsaved text, a sheet), and new
     * recovery words that nothing can show again. Until then those stay, and the screen comes once they are closed.
     */
    private var nothingOpen: Bool {
        guard store?.editorOpen != true, !model.ownChange.mutesSessionEnd else { return false }
        return !UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow?.rootViewController?.presentedViewController }
            .contains { !($0 is UISearchController) }
    }

    private var screen: some View {
        Group {
            if let store, updating {
                UpdateView().environment(store).environment(model).modifier(ProblemAlerts(store: store, updateOwed: updateOwed))
            } else if let store {
                withTransfersAccessory(store, TabView(selection: $tab) {
                    Tab("Home", systemImage: "house", value: MainTab.home) {
                        HomeView(appeared: appeared, settingsAsked: $settingsAsked).environment(store)
                    }
                    Tab("Files", systemImage: "folder", value: MainTab.files) {
                        BrowseView().environment(store)
                    }
                    if store.photos.on {
                        Tab("Photos", systemImage: "photo.on.rectangle", value: MainTab.photos) {
                            PhotosView().environment(store)
                        }
                    }
                    Tab("Shared", systemImage: "person.2", value: MainTab.shared) {
                        SharedView(visible: tab == .shared).environment(store)
                    }
                    if !store.photos.on {
                        Tab("Settings", systemImage: "gearshape", value: MainTab.settings) {
                            SettingsView().environment(store)
                        }
                    }
                    Tab(value: MainTab.search, role: .search) {
                        SearchView(query: $searchQuery).environment(store)
                    }
                }
                .tabViewSearchActivation(.searchTabSelection)
                .tabViewStyle(.sidebarAdaptable)
                .sidebarWhereThereIsRoom(sidebar)
                .onFinishedAppearing { appeared = true })
                // With nothing to scroll the bar would stay the small one it was: photos made smaller, and all of them fit.
                .tabBarMinimizeBehavior(store.photos.whole && tab == .photos ? .never : .onScrollDown)
                .modifier(InfoBeside(store: store))
                .environment(\.roomBeside, roomBeside)
                .sheet(isPresented: $showingTransfers) {
                    TransfersSheet(
                        rows: rows(store), offline: store.offline,
                        retry: { row in
                            if let id = row.queuedId { BackgroundTransfers.shared.retry(id) } else if let id = row.foregroundId { store.retry(id) }
                        },
                        remove: { row in
                            if let id = row.queuedId { BackgroundTransfers.shared.dismiss(id) } else if let id = row.foregroundId { store.dismiss(id) }
                            for id in row.queuedIds { BackgroundTransfers.shared.dismiss(id) }
                        },
                        cancel: { targets in
                            for row in targets {
                                if let id = row.queuedId { await BackgroundTransfers.shared.cancel(id) } else if let id = row.foregroundId { store.stopWaiting(id) }
                                for id in row.queuedIds { await BackgroundTransfers.shared.cancel(id) }
                            }
                        },
                        clearFinished: { store.closeTransfers() },
                        makeRoom: { showingTransfers = false; makingRoom = true }
                    )
                }
                // Something that lets transfers finish in the background is off: said once, when a transfer starts.
                .sheet(isPresented: Binding(get: { BackgroundAccess.shared.asking }, set: { if !$0 { BackgroundAccess.shared.asking = false } })) {
                    BackgroundAccessSheet()
                }
                .sheet(isPresented: $makingRoom) { StorageFullSheet(rows: rows(store)).environment(store).environment(model) }
                .sheet(item: $invitation) { link in InvitationSheet(link: link).environment(store).environment(model) }
                // Answering another device's request, from Home's banner or Devices' row.
                .sheet(item: Binding(get: { ApprovalInbox.shared.answering }, set: { ApprovalInbox.shared.answering = $0 })) { asked in
                    ApprovalSheet(flow: asked.flow)
                }
                // A mark's check, for every mark not inside Info or the viewer (rows, lists, search).
                .contactHost(.root, store: store)
                .fileViewer(Binding(get: { store.deepFile }, set: { store.deepFile = $0 }), among: store.deepSiblings, store: store)
                // Notices sit above the tab bar, and above the transfers bar while it shows.
                .onChange(of: rows(store).isEmpty, initial: true) { _, empty in NoticeCenter.shared.bottom = empty ? 76 : 124 }
                // What came through links is taken in only while the app is on screen.
                .onChange(of: scenePhase) { _, phase in store.takingIn.inFront = phase != .background }
                // While the app is on screen the lists follow the server; in the background nothing polls.
                .task(id: scenePhase) {
                    if scenePhase == .active {
                        // Beside the sync, which waits for neither: iOS takes its time to answer just after a restart. They end with it.
                        // Back from the phone's settings: the lines in Settings › Advanced read them again.
                        BackgroundAccess.shared.version += 1
                        async let _ = BackgroundAccess.shared.readNotifications()
                        // Another device may be asking this one to confirm it's you: looked for whenever the app comes to the front.
                        async let _ = ApprovalInbox.shared.load()
                        await store.liveSync()
                    }
                    if scenePhase == .background { await store.photos.keepNow() }
                }
                // Photos was switched on or off meanwhile: Settings moves, and what was open goes with it.
                .onChange(of: store.photos.on) { _, on in
                    if on, tab == .settings { showSettings() } else if !on, tab == .photos { tab = .home }
                }
                // A family's folders open in Files (the invitation sheet's), its settings in Settings.
                .onChange(of: store.familyToOpen) { _, route in
                    guard let route else { return }
                    store.whenEditorAllows {
                        if case .folders = route { tab = .files } else { showSettings() }
                    }
                }
                // Anything that routes (a link, Info's Folder row) brings its tab forward.
                .onChange(of: store.route) { _, link in
                    switch link {
                    case .home: tab = .home; store.route = nil
                    case .files, .node: tab = .files
                    case .shared, .share, .incompleteShare: tab = .shared
                    case .trash: showSettings()
                    // The reset and sign-up links never route here: AppModel.open sends each to its screen; an invitation opens its sheet.
                    case .recover, .register, .join, .incompleteInvite, nil: break
                    }
                }
                // A tap on a transfers notification: the list for a failure, else where the files are. With a text
                // editor open, each waits for it (DriveStore.whenEditorAllows, as links do): Keep editing drops it.
                .onChange(of: now(TransferNotices.shared.opening), initial: true) { _, target in
                    guard let target else { return }
                    switch target {
                    case .transfers: TransferNotices.shared.opening = nil; store.whenEditorAllows { showingTransfers = true }
                    case let .folder(id): TransferNotices.shared.opening = nil; store.route = .files(folder: id, preview: nil)
                    // Home pushes On this phone and clears it. With an editor open the notice itself waits (Home would
                    // push it under the editor): taken back now, put back only if the editor closes.
                    case .phone:
                        if store.editorOpen {
                            TransferNotices.shared.opening = nil
                            store.whenEditorAllows { TransferNotices.shared.opening = .phone; tab = .home }
                        } else {
                            tab = .home
                        }
                    // As above: Settings shows its page and clears it.
                    case .backup:
                        if store.editorOpen {
                            TransferNotices.shared.opening = nil
                            store.whenEditorAllows { TransferNotices.shared.opening = .backup }
                        } else {
                            showSettings()
                        }
                    }
                }
                // A tapped notice: Shared for a share, Settings for devices (pushed there), two-step sign-in and families, someone
                // waiting to join their family's page with Let them in open, else as it was.
                .onChange(of: now(PhonePush.shared.opening), initial: true) { _, target in
                    switch target {
                    case .shared: PhonePush.shared.opening = nil; store.route = .shared(byMe: false)
                    // Settings clears it once Devices is pushed; kept editing, it goes without being opened.
                    // Asked once: the same tap is looked at again after an app lock.
                    case .devices where devicesAsked: break
                    case .devices:
                        devicesAsked = store.editorOpen
                        store.whenEditorAllows({ devicesAsked = false; showSettings() }, dropped: { devicesAsked = false; PhonePush.shared.opening = nil })
                    case .families, .account: PhonePush.shared.opening = nil; store.whenEditorAllows { showSettings() }
                    // The family's page is pushed in Settings (familyToOpen), and their Let them in opens once its list is read.
                    case let .letIn(groupId, waiting):
                        PhonePush.shared.opening = nil
                        store.whenEditorAllows { showSettings(); store.openLetIn(groupId, waiting: waiting) }
                    case let .family(groupId):
                        PhonePush.shared.opening = nil
                        store.whenEditorAllows { showSettings(); store.openFamilyPage(groupId) }
                    case let .folder(id): PhonePush.shared.opening = nil; store.route = .node(id: id)
                    case .app: PhonePush.shared.opening = nil
                    case nil: break
                    }
                }
                // A Home Screen quick action (signed out, it waited for sign-in): Search, or the + menu's
                // action in the folder last added to, or Files when that folder is gone.
                .onChange(of: now(QuickActions.shared.pending), initial: true) { _, action in
                    guard let action else { return }
                    QuickActions.shared.pending = nil
                    if action == .search { store.whenEditorAllows { tab = .search }; return }
                    Task {
                        guard let root = await store.loadRoot() else { return }
                        // Your own drive's only: a family folder last saved into is Save to HushOS's to check, not a quick action's.
                        var folder = Places.last().flatMap { $0.family == nil ? $0.id : nil }
                        if let id = folder, id != root, await store.lookUp(id)?.isFolder != true {
                            Places.forget()
                            folder = nil
                        }
                        store.pendingAdd = .init(folder: folder ?? root, action: action)
                        store.route = .files(folder: folder == root ? nil : folder, preview: nil)
                    }
                }
                .onChange(of: now(model.pendingLink), initial: true) { _, url in
                    guard let url else { return }
                    model.pendingLink = nil
                    let tapped = model.linkTapped
                    Task { await route(url, store: store, tapped: tapped) }
                }
                // Notifications, in the app's own words, where iOS allows HushOS already (PhonePush.askOnce): once per account.
                .alert("Turn on notifications?", isPresented: Binding(get: { PhonePush.shared.offer != nil }, set: { if !$0 { PhonePush.shared.offer = nil } })) {
                    Button("Not now", role: .cancel) { PhonePush.shared.offer = nil }
                    // Taken now: the alert clears `offer` as it closes, before the task runs.
                    Button("Turn on") { let offer = PhonePush.shared.offer; Task { await PhonePush.shared.accept(offer) } }
                } message: {
                    Text("Get notified about sign-ins, shares and invitations")
                }
                .alert("That page is only on the web.", isPresented: $webOnly) {
                    Button("OK", role: .cancel) {}
                }
                .modifier(ProblemAlerts(store: store, updateOwed: updateOwed))
            } else {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity).background(Alpine.ground)
            }
        }
        // The moment a request says the session is over, find out whether this phone was removed: under the tabs and UpdateView alike.
        .onChange(of: store?.error) { _, error in
            // Marked before the question goes out, so the alert below never shows ahead of the answer.
            if error == DriveStore.sessionEnded, let refused = store?.vault.api.session {
                model.sessionCheck = .checking
                Task { await model.sessionEnded(refused: refused) }
            }
        }
        .alert("You’ve been signed out", isPresented: Binding(get: { store?.error == DriveStore.sessionEnded && model.sessionCheck == .kept }, set: { if !$0 { store?.error = nil } })) {
            Button("Sign in") {
                guard let store else { return }
                store.error = nil
                model.sessionLost(ended: store.vault.api.session)
            }
        } message: {
            Text("You were signed out. Sign in to carry on.")
        }
        #if DEBUG
        // Evidence runs: -HushOSTab files|shared|settings|search picks the tab at launch (DebugStart).
        .task { if let start = DebugStart.tab { tab = start } }
        #endif
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
    }

    /* What a tap asked for, once it can be gone to: one that comes as the app locks waits for the unlock, and isn't dropped with the drive. */
    private func now<Asked>(_ asked: Asked?) -> Asked? {
        guard appeared, !model.shut, asked != nil, (try? AppLock.shared.requireOpen()) != nil else { return nil }
        return asked
    }

    var body: some View {
        screen
        // Notifications, asked once per account once this screen settles (after a sign-in, a sign-up's words, or the
        // first start of a build that asks), never over a sheet or dialog. Again for each session the screen shows. Not while an
        // update is owed: the question's alert is the tabs', and it would count as asked.
        .task(id: updateOwed ? nil : model.vault.map(ObjectIdentifier.init)) { if !updateOwed { await PhonePush.shared.askOnce() } }
        .task(id: updateOwed) {
            while updateOwed, !updating, !Task.isCancelled {
                if store != nil, nothingOpen {
                    OpenSearch.close()
                    updating = true
                } else {
                    try? await Task.sleep(for: .milliseconds(400))
                }
            }
            // Said by the screen, and not once more by an alert when the tabs are back.
            if updating, store?.error == AppUpdate.words { store?.error = nil }
            if !updateOwed { updating = false }
        }
        .task(id: scenePhase) {
            guard scenePhase == .active, let origin = model.vault?.api.session.origin else { return }
            await UpdateOwed.shared.look(origin)
        }
        // Signed out or removed under the question: it never comes back for an account that's gone.
        .onDisappear { PhonePush.shared.offer = nil }
        // A new vault (a sign-in again after Change password or Rotate account key ended the old session)
        // replaces the store's in place: the old one's session is dead and its keys may be too.
        .task(id: model.vault.map(ObjectIdentifier.init)) {
            guard let vault = model.vault else { return }
            // Known from an earlier start: no tab shows first.
            if store == nil { updating = updateOwed }
            if let store { await store.adopt(vault) } else { store = DriveStore(vault: vault) }
            // Another session: what the last one was asked to approve is not this one's.
            Task { await ApprovalInbox.shared.load() }
            // The session's ends (sign-out, deletion, a lost session) reset its families from the model, never from a view's lifecycle.
            model.driveStore = store
            // Back from the app lock: the tab, and the editor that was open.
            if let store, let resume = model.resume {
                model.resume = nil
                // Something tapped meanwhile goes first: it leads elsewhere.
                let tapped = TransferNotices.shared.opening != nil || PhonePush.shared.opening != nil || QuickActions.shared.pending != nil || model.pendingLink != nil
                if !tapped { tab = resume.tab }
                resumeEditor(tapped ? nil : resume.editor, instead: resume.editor, in: store)
            }
        }
        // Its file, once the tabs are there to follow it.
        .onChange(of: appeared) {
            guard appeared, let store, let editor = store.resumeEditor else { return }
            if store.route == nil { store.route = .node(id: editor.ref.nodeId) } else { resumeEditor(nil, instead: editor, in: store) }
        }
        .onChange(of: tab) { _, tab in model.tab = tab }
        // What was shared to HushOS while it was locked.
        .task(id: appeared && scenePhase == .active) { if appeared, scenePhase == .active { await store?.takeShared() } }
    }

    /* The editor to open again; none when something else was asked for, and what it had unsaved is said to be there. */
    private func resumeEditor(_ editor: DriveStore.KeptEditor?, instead: DriveStore.KeptEditor?, in store: DriveStore) {
        store.resumeEditor = editor
        // Its family may have ended while the app was locked.
        store.followEnds()
        if editor == nil, let instead { store.sayKept(instead, "Your unsaved changes stay on this phone and come back with the file.") }
    }

    /* Settings: its tab, or its page on Home where Photos has that. */
    private func showSettings() {
        if store?.photos.on == true { (settingsAsked, tab) = (true, .home) } else { tab = .settings }
    }

    /* A link, once signed in: the tab it belongs to, then the place inside it. */
    private func route(_ url: URL, store: DriveStore, tapped: ContinuousClock.Instant) async {
        switch AppLinks.parse(url, server: model.origin) {
        case .success(.join(let token)):
            store.whenEditorAllows { invitation = InvitationLink(token: token) }
        case .success(.incompleteInvite):
            store.whenEditorAllows { invitation = InvitationLink(token: nil) }
        case .success(let link):
            // The tab follows the route (below); the tab's view picks the rest up once it is on screen.
            store.route = link
            // Not now: one that started the app came before anything of the drive was read.
            store.routedAt = tapped
        case .failure(.otherServer(let host)):
            store.notify("That link is for another HushOS server (\(host)).")
        case .failure(.webOnly):
            // Billing, pricing, the operator console, the website: said, never opened from here, so the
            // app holds no way to a page that sells plans (App Review 3.1.3(f)). Android says the same.
            webOnly = true
        case .failure(.malformed):
            store.notify("That link isn’t complete. Ask for a new one.")
        case .failure(.unsupported):
            break
        }
    }
}

extension EnvironmentValues {
    /* Whether the window has room for Info beside the list (RoomBeside.info); MainView sets it. */
    @Entry var roomBeside = false
}

extension View {
    /*
     * The tabs as a sidebar where both size classes are regular (iPhone Duo's inner display either
     * way up, an iPad), as Apple asks of a foldable; the system's tab bar everywhere else, the outer
     * display included. The sidebar's toggle lives in the system navigation bar every screen shows.
     * The tab and what each tab has open stay as the window changes.
     */
    @ViewBuilder func sidebarWhereThereIsRoom(_ sidebar: Bool) -> some View {
        if #available(iOS 27.0, *) {
            defaultTabBarPlacement(sidebar ? .sidebar : .automatic)
        } else {
            self
        }
    }
}

/*
 * What an action's error says. That this version is no longer served has a screen of its own (UpdateView); until the server
 * has said so of the app itself, the way to the update is here.
 */
private struct ProblemAlerts: ViewModifier {
    let store: DriveStore
    let updateOwed: Bool
    private var said: Bool { store.error == DriveStore.sessionEnded || (updateOwed && store.error == AppUpdate.words) }

    func body(content: Self.Content) -> some View {
        content
            .alert("Update HushOS", isPresented: Binding(get: { store.error == AppUpdate.words && !said }, set: { if !$0 { store.error = nil } })) {
                Button("Not now", role: .cancel) { store.error = nil }
                Button("Update") { store.error = nil; UIApplication.shared.open(AppUpdate.page) }
            } message: {
                Text(AppUpdate.words)
            }
            .alert("That didn’t work", isPresented: Binding(get: { store.error != nil && store.error != AppUpdate.words && !said }, set: { if !$0 { store.error = nil } })) {
                Button("OK") { store.error = nil }
            } message: {
                Text(store.error ?? "")
            }
    }
}
