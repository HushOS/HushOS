import QuickLook
import HushOSKit
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

/* The tree: the top folder, each folder pushing the next, with the actions a cloud drive offers. */
struct BrowseView: View {
    @Environment(DriveStore.self) private var store
    @State private var rootId: String?
    /* The top folder couldn't be read and isn't asked for again by itself (`rootMayLoad`): said, with Try again. */
    @State private var unloaded = false
    /* Folders of this person's own (`Opened`), or the family's pages and its folders (FamilyRoute), which Files' top pushes too. */
    @State private var path = NavigationPath()
    /*
     * The top folder has finished appearing (Appeared.swift). A link waits for that and then pushes its
     * folders the way a tap does, so a folder opened from a link looks exactly like one opened by hand.
     */
    @State private var shown = false
    /* The stack has been on screen, whether or not the top folder could be read: a family opens over either. */
    @State private var ready = false
    /* The family of the folder a link opened, whose pages aren't in the path to notice a leave (FamilyPage's do); nil at the top. */
    @State private var linkedFamily: String?
    /* The link or notice being followed until its place is known. */
    @State private var following: Following?
    /* Its page is on screen and finished appearing: a path changed under a page still on its way draws both. */
    @State private var waiting = false

    var body: some View {
        NavigationStack(path: $path) {
            Group {
                if let rootId {
                    FolderView(folderId: rootId, title: "Files", isRoot: true)
                        .onFinishedAppearing { shown = true; ready = true }
                } else if let families = store.familyList, !families.isEmpty {
                    // This person's own files aren't here (yet, or they couldn't be read): their family opens all the same.
                    List {
                        FamilyPlacesSection(families: families, disabled: false) { EmptyView() }
                        Section { if unloaded { UnloadedView().bareRow() } else { ProgressView().frame(maxWidth: .infinity).bareRow(top: Alpine.Space.s12) } }
                    }
                    .listStyle(.insetGrouped)
                    .environment(\.defaultMinListRowHeight, 1)
                    .listSectionSpacing(Alpine.Space.s4)
                    .alpineGrouped()
                    .screenChrome(title: "Files", root: true)
                    .onFinishedAppearing { ready = true }
                } else {
                    Group { if unloaded { UnloadedView() } else { ProgressView() } }
                        .frame(maxWidth: .infinity, maxHeight: .infinity).background(Alpine.ground)
                        .onFinishedAppearing { ready = true }
                }
            }
            .familyDestinations(store: store) { path = NavigationPath() }
            .navigationDestination(for: FollowingRoute.self) { _ in
                if let link = following {
                    FollowingView(following: link) {
                        link.again()
                        Task { await follow(link) }
                    } shared: {
                        path = NavigationPath()
                        store.route = .shared(byMe: false)
                    }
                    .onFinishedAppearing {
                        waiting = true
                        if let now = following, now.answered { Task { await follow(now) } }
                    }
                    .onDisappear { waiting = false }
                }
            }
        }
        // Keyed on the session: a first load a new session's adoption dropped is asked again under it.
        .task(id: store.sessionKey) {
            // Cancelled, another session's load (or this tab's next visit) answers for the top folder: this one sets nothing over it.
            let first = await store.loadRoot()
            guard !Task.isCancelled else { return }
            (rootId, unloaded) = (first, false)
            // It couldn't be read (the server, or no connection yet): asked again while Files waits for it, saying nothing more.
            while rootId == nil, store.rootMayLoad {
                try? await Task.sleep(for: .seconds(10))
                guard !Task.isCancelled else { return }
                // Nothing asks in the background, nor for a session being asked about; one that stands after all goes on from here.
                if store.error == DriveStore.sessionEnded || UIApplication.shared.applicationState != .active { continue }
                let root = await store.loadRoot(quietly: true)
                guard !Task.isCancelled else { return }
                rootId = root
            }
            unloaded = rootId == nil
        }
        // Read after all, by a Try again here or on another tab.
        .onChange(of: store.rootId) { _, id in if rootId == nil, let id { (rootId, unloaded) = (id, false) } }
        .onChange(of: store.route, initial: true) { _, link in
            guard shown, let link else { return }
            route(link)
        }
        // A link that came before the top folder was on screen.
        .onChange(of: shown) { _, now in
            guard now, let link = store.route else { return }
            route(link)
        }
        .onChange(of: store.familyToOpen, initial: true) { _, route in openFamily(route) }
        .onChange(of: ready) { _, _ in openFamily(store.familyToOpen) }
        .onChange(of: path.isEmpty) { _, top in
            guard top else { return }
            linkedFamily = nil
            // Back from a link still being looked for: it opens nothing any more.
            if following?.paged == true { following = nil }
        }
        // Another session of the same account goes on looking; a link never opens on another account.
        .onChange(of: store.sessionKey) { _, _ in
            guard let link = following else { return }
            if store.account == link.account { Task { await follow(link) } } else {
                if link.paged { path = NavigationPath() }
                following = nil
            }
        }
        // It couldn't be told where a link leads: looked for again as the live sync goes on.
        .onChange(of: store.looksAgain) { _, _ in if let link = following, link.failed, !link.maybeShared, !link.looking { Task { await follow(link) } } }
        .onChange(of: store.leftFamily) { _, left in if let left, left.groupId == linkedFamily { path = NavigationPath() } }
    }

    /* A family opened from its invitation: its folders, alone over Files' top, as its row opens them. */
    private func openFamily(_ route: FamilyRoute?) {
        guard ready, case .folders? = route, let route else { return }
        store.familyToOpen = nil
        following = nil
        path = NavigationPath([route])
    }

    /* A link's folder or file, taken from the store: this screen follows it, in the last one's place. */
    private func route(_ link: AppLink) {
        switch link {
        case .files, .node:
            store.route = nil
            let link = Following(link, since: store.routedAt, for: store.account)
            // The last one's page, still there, is this one's now: whatever becomes of it, no page is left without a link.
            if following?.paged == true { link.page() }
            following = link
            Task { await follow(link) }
        default:
            break
        }
    }

    /*
     * The folders down to a link's folder or file, pushed so Back walks up, and the file in the viewer over them. Until it is
     * known where that is, its place waits here: Files with a notice over it would say something that may be wrong.
     */
    private func follow(_ link: Following) async {
        let attempt = link.begin()
        // Another link, Back, another session, or this one looked for again since: nothing of this time opens.
        let session = store.sessionKey
        var stands: Bool { following === link && link.attempt == attempt && store.sessionKey == session && store.account == link.account }
        func looking() {
            guard stands, !link.paged else { return }
            link.page()
            path = NavigationPath([FollowingRoute()])
        }
        /* Nil: this time is over, or it can't be told or found, which the link's page says. */
        func sought(_ id: String, in folder: Opened? = nil, of drive: String? = nil, opens: Bool = true) async -> Sought? {
            let found = await store.seek(id, in: folder, of: drive, since: link.since, looking: looking)
            guard stands else { return nil }
            switch found {
            case .unknown(let why): looking(); link.ended(why)
            case .maybeShared where opens: looking(); link.ended(nil, maybeShared: true)
            default: return found
            }
            return nil
        }
        _ = await store.loadRoot()
        guard stands else { return }
        // The folders to open, and the file: nil without one, and when it isn't in a folder that is (`missing`: what is said then).
        var (trail, file, missing): ([Opened], Opened?, String?) = ([], nil, nil)
        switch link.link {
        case .files(let folder, let preview):
            if let folder, folder != store.rootId {
                guard let found = await sought(folder) else { return }
                guard case .here(let item, let above) = found, item.isFolder else { return gone(link) }
                trail = above + [item]
            }
            if let preview {
                guard let found = await sought(preview, in: trail.last, opens: false) else { return }
                switch found {
                case .here(let item, _) where !item.isFolder: file = item
                case .maybeShared: missing = "This couldn’t be found."
                default: missing = "This isn’t available any more."
                }
            }
        case .node(let id):
            // An editor opened again after a lock says which drive's: another may have an item of the same id.
            let editor = store.resumeEditor.flatMap { $0.ref.nodeId == id ? $0 : nil }
            guard let found = await sought(id, of: editor?.ref.workspaceId) else { return }
            guard case .here(let item, let above) = found else {
                // Its family let go of: what was unsaved went with it, and nothing says that it comes back.
                return gone(link, of: editor)
            }
            trail = above + (item.isFolder && item.id != store.rootId ? [item] : [])
            file = item.isFolder ? nil : item
        default: return
        }
        guard shown(link) else { return }
        following = nil
        path = NavigationPath(trail)
        linkedFamily = trail.last.flatMap { store.familyAreaGroups[$0.node.workspaceId.lowercased()] }
        if let missing { store.notify(missing) }
        guard let file else { return }
        let parent = file.node.parentId ?? store.rootId ?? ""
        if store.folders[parent] == nil { await store.refresh(folder: parent) }
        // Left while its folder loaded, for Back or another link: it opens nothing any more.
        guard store.sessionKey == session, following == nil, path.count == trail.count else { return }
        store.deepSiblings = (store.folders[parent] ?? [file]).filter { !$0.isFolder }
        Opener.open(file, store: store) { store.deepFile = $0 }
    }

    /*
     * Whether a link's answer may show now: its page, where it has one, is on screen. If not (still sliding in, or another tab
     * is in front), nothing waits and nothing is kept of the answer: the page's appearing looks again.
     */
    private func shown(_ link: Following) -> Bool {
        if link.paged, !waiting { link.waits() }
        return !link.answered
    }

    private func gone(_ link: Following, of editor: DriveStore.KeptEditor? = nil) {
        // Not shown yet, it is looked for once more, and the editor with it.
        guard shown(link) else { return }
        if editor != nil { store.resumeEditor = nil }
        if link.paged { path = NavigationPath() }
        following = nil
        guard let editor, editor.unsaved else { return store.notify("This isn’t available any more.") }
        store.sayKept(editor, DriveStore.editorAway, otherwise: "This isn’t available any more.")
    }
}

/*
 * A folder out of what somebody shares with this account closes when that share ends, as the viewer does: its names are no
 * longer this person's to read. Only the server's list of shares says so, and only of the share that held the folder. A viewer
 * over it goes first, or stays with an open editor's text. Folders above it close as they come back on screen.
 */
private struct ClosesWithShare: ViewModifier {
    @Environment(DriveStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    /* The very row this place on the stack was opened with; nil for Files' top and a family's own pages. */
    let folder: Opened?
    /* The share it is open through, noted as it first comes on screen: `share` is nil in this account's own and in a family's. */
    @State private var open: SharedHold?
    @State private var openedAt = ContinuousClock.now

    func body(content: Self.Content) -> some View {
        content
            .task(id: "\(store.mountsSeen)-\(store.viewerOpen)-\(store.offlineVersion)-\(store.myWorkspace ?? "")") {
                guard let folder else { return }
                if open == nil {
                    // Whose it is may not be known yet, without the shares and this account's own drive.
                    guard store.owner(of: folder) != .unknown else { return }
                    let through = await store.openedThrough(folder)
                    guard !Task.isCancelled else { return }
                    open = SharedHold(through: through)
                }
                guard var held = open, held.share != nil else { return }
                store.sharedFoldersOnScreen.insert(folder.ref)
                // Opened before the shares were listed at all.
                guard store.mountsSeen > 0 else { Task { await store.askSharesAgain() }; return }
                // It was kept, and that is how its end was found out.
                var ended = store.keptGone(folder.ref, since: openedAt)
                if !ended {
                    ended = await store.standing(folder, held: &held) == .ended
                    guard !Task.isCancelled else { return }
                    open = held
                }
                guard ended, !store.viewerOpen else { return }
                store.sayShareEnded(folder, through: held.share)
                dismiss()
            }
            .onAppear { if open?.share != nil { Task { await store.askSharesAgain() } } }
            .onDisappear { if let folder { store.sharedFoldersOnScreen.remove(folder.ref) } }
    }
}

/*
 * A folder as the board draws it: a large title with Add and More in the bar, the
 * access banner when it is shared, then one card of 56pt rows that say who can open
 * each thing. Selecting swaps the tab bar for a labelled toolbar. Trash lives in
 * Settings (the user's call over the board, which put it here).
 */
struct FolderView: View {
    @Environment(DriveStore.self) private var store
    let folderId: String
    let title: String
    var isRoot = false
    /* The row it was opened with, for a folder on a stack. */
    var opened: Opened?
    @State private var loaded = false
    @State private var showingImporter = false
    @State private var showingFolder = false
    @State private var showingPhotos = false
    @State private var showingCamera = false
    @State private var showingScanner = false
    @State private var action: NodeAction?
    @State private var viewing: Opened?
    // How this drive's lists are ordered, kept across launches; folders always come first.
    @AppStorage("files.sortKey") private var sortKey = SortKey.name
    @AppStorage("files.sortAscending") private var sortAscending = true
    // List or grid, kept on this phone for every folder.
    @AppStorage("files.view") private var layout = FolderLayout.list
    @State private var query = ""
    @FocusState private var searchFocused: Bool
    @State private var tagFilter: String?
    @State private var selecting = false
    @State private var selection: Set<String> = []
    @State private var movingMany = false
    /* An item that doesn't open here, to be deleted for good, with what goes of what came through links into it. */
    @State private var deletingForever = DeletionAsk<(item: UnreadableItem, loss: WaitingLoss, after: AskedAgain?)>()
    @State private var onScreen = false

    private var selectedItems: [Opened] { children.filter { selection.contains($0.id) } }

    /* The tag list this folder's items are tagged in: its family folder's, shared with the family, or My files'. */
    private var tagList: TagRegistry { store.tagRegistry(ofFolder: folderId) }

    /* A family folder, which checks its family again while it is on screen. */
    private var family: Bool { store.isFamilyFolder(folderId) }
    /* What this folder takes (FolderCapabilities): upload, paste, a new folder, a selection. */
    private var can: FolderCapabilities { store.capabilities(ofFolder: folderId) }
    /* A folder of a family the server says this account was removed from (shown until the family is accepted again). */
    private var removed: Bool { store.folderProblems[folderId] == .removed }

    @Environment(\.scenePhase) private var scenePhase

    /* Nothing to show while the server refuses this account's drive. */
    private var waitsForDrive: Bool { store.folders[folderId] == nil && store.waitsForDrive(folderId) }

    /* A problem stands in for the rows: always when there are none, and in a family folder whenever it has one (never "Nothing here yet"). */
    private var problemShown: Bool {
        if waitsForDrive { return true }
        guard let problem = store.folderProblems[folderId] else { return false }
        if store.folders[folderId] == nil { return true }
        if case .family = problem { return children.isEmpty }
        return false
    }

    /* The active tag when it is what empties the list: the folder has items, none carry it. */
    private var filteredOutTag: Tag? {
        guard let tagFilter, let items = store.folders[folderId], !items.isEmpty else { return nil }
        return tagList.tags.first { $0.id == tagFilter }
    }

    private var searching: Bool { !query.trimmingCharacters(in: .whitespaces).isEmpty }

    /* Tiles, unless a search is showing: each result needs its location line, which only a row has. */
    private var gridShown: Bool { layout == .grid && !searching }

    private static let tileGap = Alpine.Space.s3

    /* As many 150pt tiles as fit across: two on a phone held upright, more on its side or on an iPad. */
    private static let tileColumns = [GridItem(.adaptive(minimum: 150), spacing: tileGap, alignment: .top)]

    private var children: [Opened] {
        let needle = query.trimmingCharacters(in: .whitespaces)
        var items: [Opened]
        if !needle.isEmpty {
            items = store.items(under: folderId).filter { $0.name.localizedCaseInsensitiveContains(needle) }.sorted(by: Opened.byName)
        } else {
            // Sorted in the store once per change; this is read several times a draw.
            // Before the first listing: the folders made here meanwhile (ConfirmedFolders), filtered and selectable like any row.
            items = store.sortedChildren(of: folderId, by: sortKey, ascending: sortAscending) ?? store.confirmedRows(in: folderId)
        }
        if let tagFilter { items = items.filter { tagList.nodes(with: tagFilter).contains($0.id) } }
        return items
    }

    /* What this folder holds that doesn't open here, after its rows; a search or a tag finds none of it (there is no name or tag to find). */
    private var unreadable: [UnreadableItem] { searching || tagFilter != nil ? [] : store.unreadable[folderId] ?? [] }

    /* New folders and queued files on their way here, first: drawn at once, inert until the server has them. */
    private var pending: [PendingRow] { searching || tagFilter != nil ? [] : store.pendingRows(in: folderId) }

    /* The nearest shared folder from here up, and what the banner says about it. */
    private var banner: (folder: String, text: String, link: Bool)? {
        guard let shared = store.sharedAncestor(from: folderId),
              let text = store.accessSentence(for: shared, here: shared == folderId) else { return nil }
        return (shared, text, (store.sharing[shared]?.links ?? 0) > 0)
    }

    @Environment(\.dismiss) private var dismiss

    private var headerTitle: String {
        guard selecting else { return title }
        return selection.isEmpty ? "Select items" : "\(selection.count) selected"
    }


    var body: some View {
        Group {
            if gridShown {
                // Tiles scroll on their own: in a list row, every tile in the row would get the first one's long-press menu.
                ScrollView {
                    VStack(alignment: .leading, spacing: 0) {
                        // A list's section header sets the headline font on what has none (the search field); so does this.
                        // Only with something in it, as over rows, so the first card starts where the list's does.
                        if headerShown { header.font(Theme.Text.headline).padding(.top, Alpine.Space.s2).padding(.bottom, Alpine.Space.s3) }
                        if !places.isEmpty { placesCard.padding(.bottom, Alpine.Space.s4) }
                        grid
                    }
                    .padding(.horizontal, Alpine.Space.s4)
                }
            } else {
                List {
                    if !places.isEmpty {
                        FamilyPlacesSection(families: places, disabled: selecting) { listHeader }
                    }
                    Section {
                        content
                    } header: {
                        if places.isEmpty { listHeader }
                    }
                }
                .listStyle(.insetGrouped)
                .environment(\.defaultMinListRowHeight, 1) // Item rows set their own 56pt; furniture rows keep their own height.
                .listSectionSpacing(Alpine.Space.s4)
            }
        }
        // The top folder's rows on screen: the drive's first rows, if Files is where it opened (DriveStore's FirstRows).
        .onChange(of: folderId == store.rootId && !children.isEmpty, initial: true) { _, shown in
            if shown { FirstRows.shown("Files") }
        }
        // A family folder's own time to its rows; on the screen again after another, it opens again.
        .onAppear { if family { FamilyMarks.opened(folderId, rows: store.folders[folderId]?.count) } }
        .onChange(of: family) { _, now in if now { FamilyMarks.opened(folderId, rows: store.folders[folderId]?.count) } }
        .onChange(of: store.folders[folderId]?.count) { _, rows in if let rows { FamilyMarks.shown(folderId, rows: rows) } }
        .onDisappear { FamilyMarks.left(folderId) }
        .alpineGrouped()
        .screenChrome(title: headerTitle, root: isRoot) { headerActions }
        // "Search in Lisbon 2026": this folder and the ones inside it, in the system's field under the bar as in
        // Apple's Files. The top level searches from the search tab.
        // A folder of a family this account was removed from has nothing to search: no field.
        .folderSearch(isRoot || removed ? nil : title, text: $query, focused: $searchFocused)
        // While selecting, Done ends it; Back would leave with a selection made.
        .navigationBarBackButtonHidden(selecting)
        .toolbar(selecting ? .hidden : .automatic, for: .tabBar)
        .navigationDestination(for: Opened.self) { folder in
            // Handed over, not inherited: the header's buttons can be drawn before a pushed folder has its stack's environment.
            FolderView(folderId: folder.id, title: folder.name, opened: folder).environment(store)
        }
        .refreshable {
            await store.refresh(folder: folderId)
            if isRoot {
                await store.refreshFamilies(force: true)
                for family in places where store.manages(family.id) { await store.countWaiting(family.id) }
            }
            // A family folder's tag list is the family's: what others tagged in it comes with the rows.
            if let workspace = store.tagWorkspace(ofFolder: folderId) { await store.refreshTags(in: workspace) }
            await store.refreshSharing()
            // Kept folders catch up on a pull too, a share's included.
            await store.syncKeptNow()
        }
        // Selecting, the system's bottom bar takes the tab bar's place, as in Files and Photos.
        .toolbar {
            if selecting {
                // What every picked item allows, worked out once for the whole bar: it reads each item's place, which can
                // look through every folder this phone has listed, and a family folder may hold thousands.
                let picked = selectedItems
                SelectBar(store: store, items: picked, can: store.capabilities(of: picked), trashing: trashingSelection,
                          action: $action, moving: $movingMany) { endSelecting() }
            }
        }
        .safeAreaInset(edge: .bottom) {
            if !selecting, can.upload, let clip = store.clipboard, let first = clip.items.first {
                PasteBar(
                    text: clip.items.count > 1 ? "Paste \(clip.items.count) items here" : "Paste “\(first.name)” here",
                    reason: store.pasteProblem(into: folderId),
                    paste: { Task { await store.paste(into: folderId) } },
                    clear: { store.clipboard = nil }
                )
            }
        }
        // Notices never cover the paste bar: they are lifted by its height. The bottom bar while selecting is where the
        // tab bar was, which they already clear.
        .onChange(of: !selecting && store.clipboard != nil, initial: true) { _, shown in
            NoticeCenter.shared.bars[folderId] = shown ? 72 : nil
        }
        .onDisappear { NoticeCenter.shared.bars[folderId] = nil }
        .onAppear { if !selecting && store.clipboard != nil { NoticeCenter.shared.bars[folderId] = 72 } }
        // The list it was opened from goes only after this: its row is still among those on screen.
        .onAppear { store.sawRestored(folder: folderId) }
        .alert("Delete this item forever?", isPresented: $deletingForever.shown) {
            Button("Cancel", role: .cancel) {}
            if let (item, loss, _) = deletingForever.what {
                if loss == .failed { Button("Try again") { askDeleteForever(item) } } else if loss.isKnown {
                    Button("Delete forever", role: .destructive) { deleteForever(item, loss.told) }
                }
            }
        } message: {
            Text(["It and everything in it are deleted. This can’t be undone.", deletingForever.what.flatMap { $0.loss.words(after: $0.after) }].compactMap(\.self).joined(separator: " "))
        }
        .onAppear { onScreen = true }
        .onDisappear { onScreen = false }
        .sheet(isPresented: $movingMany) {
            MovePicker(items: selectedItems).environment(store)
                .onDisappear { endSelecting() }
        }
        .uploadFlow(into: folderId, opened: opened, named: title, importer: $showingImporter, folder: $showingFolder, photos: $showingPhotos, camera: $showingCamera, scan: $showingScanner)
        // A quick action for this folder: the + menu's action, once the push has settled (a sheet
        // asked for mid-push is dropped).
        .onChange(of: store.pendingAdd, initial: true) { _, pending in
            guard let pending, pending.folder == folderId, pending.action == .newFolder ? can.newFolder : can.upload else { return }
            store.pendingAdd = nil
            Task {
                try? await Task.sleep(for: .milliseconds(600))
                switch pending.action {
                case .uploadFiles: showingImporter = true
                case .uploadPhotos: showingPhotos = true
                case .newFolder: Rename.newFolder(in: folderId, named: title, store: store)
                case .search: break
                }
            }
        }
        .nodeActionSheets(action: $action, store: store)
        .fileViewer($viewing, among: children, store: store)
        .modifier(ClosesWithShare(folder: isRoot ? nil : opened))
        .onChange(of: children.map(\.id)) { _, ids in selection.formIntersection(ids) }
        // Its tag deleted, here or by someone else in the family: the folder again, never an empty list under no tag.
        .onChange(of: tagFilter != nil && tagList.standing(tagFilter) == nil) { _, gone in if gone { tagFilter = nil } }
        // Typing into a grid's search swaps the tiles for rows, and the field moves with them; the keyboard stays.
        .onChange(of: gridShown) {
            guard searchFocused else { return }
            Task { searchFocused = true }
        }
        // Keyed on the session too: a first listing a new session's adoption dropped is asked again under it.
        .task(id: store.sessionKey) {
            // A family folder checks its family again while browsing when the last check is a few minutes old.
            if family { await store.refreshFamilyIfStale(folder: folderId, maxAge: 180) }
            if store.folders[folderId] == nil { await store.refresh(folder: folderId) }
            // A family folder's list is the family's: read again each time, as others tag in it too.
            if let workspace = store.tagWorkspace(ofFolder: folderId) { await store.refreshTags(in: workspace) }
            else if store.tags.tags.isEmpty { await store.refreshTags() }
            loaded = true
            #if DEBUG
            // Evidence runs: -HushOSInfo <id> or -HushOSShare <id> opens that row's Info or Share (DebugStart).
            if let item = DebugStart.item(in: store.folders[folderId] ?? []) { action = item }
            #endif
        }
        // Who waits to be let in, for the count on the family's row: while Files' top is on screen, as often as the web asks.
        .task(id: scenePhase == .active ? places.map(\.id).filter { store.manages($0) } : []) {
            let managed = places.map(\.id).filter { store.manages($0) }
            while scenePhase == .active, !managed.isEmpty, !Task.isCancelled {
                for id in managed { await store.countWaiting(id) }
                try? await Task.sleep(for: .seconds(60))
            }
        }
        // Back in the foreground, a family folder checks its family again (at most once a minute).
        .onChange(of: scenePhase) { _, phase in
            guard phase == .active, family else { return }
            Task { await store.refreshFamilyIfStale(folder: folderId, maxAge: 60) }
        }
        // Rows dropped from under an open folder (a sign-in, a failed change) load again rather than leave a skeleton.
        .onChange(of: store.folders[folderId] == nil) { _, gone in
            guard gone, loaded, store.folderProblems[folderId] == nil, !store.loading.contains(folderId) else { return }
            Task { await store.refresh(folder: folderId) }
        }
    }

    /* The family, above this person's own files at the top of Files, whatever the list below shows. */
    private var places: [GroupSummary] { isRoot ? store.familyList ?? [] : [] }

    /* The same over tiles, which have no list to draw its card: drawn as the list's card is, the surface with the
       list's corners and no edge, so switching to tiles moves nothing above them. */
    private var placesCard: some View {
        VStack(spacing: 0) {
            ForEach(places) { family in
                NavigationLink(value: FamilyRoute.folders(family.id)) {
                    HStack(spacing: Alpine.Space.s2) {
                        FamilyPlaceRow(family: family)
                        Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary).accessibilityHidden(true)
                    }
                    .padding(.horizontal, Alpine.Space.s4)
                }
                .buttonStyle(.plain)
                .disabled(selecting)
            }
        }
        .background(Alpine.surface, in: RoundedRectangle(cornerRadius: Theme.listCorner, style: .continuous))
    }

    /* The header over a list's first card, only with something in it, so the first row starts at the list's own
       first-section margin, as on Home, Shared and Account. */
    @ViewBuilder private var listHeader: some View {
        if headerShown { header.listRowInsets(EdgeInsets(top: Alpine.Space.s2, leading: 0, bottom: Alpine.Space.s3, trailing: 0)) }
    }

    /* Whether `header` has anything to show (it is the offline line, who can open the folder and the tag filter). */
    private var headerShown: Bool {
        store.offline || ArrivalsLine.shown(store, in: folderId) || (!searching && (banner != nil || store.receivedSentence(for: folderId) != nil)) || tagList.tags.contains { $0.id == tagFilter }
    }

    /* The title and its actions, then search, offline, who can open it and the tag filter: the same over rows and tiles. */
    private var header: some View {
        VStack(alignment: .leading, spacing: Alpine.Space.s3) {
            if store.offline { OfflineCapsule() }
            if ArrivalsLine.shown(store, in: folderId) { ArrivalsLine(folderId: folderId) }
            if let banner, !searching {
                AccessBanner(text: banner.text, link: banner.link) {
                    if let folder = store.known(banner.folder) { action = .share(folder) }
                }
            } else if let received = store.receivedSentence(for: folderId), !searching {
                // Someone else's folder: who shared it and what you can do, with nothing to manage.
                AccessBanner(text: received, manage: nil)
            }
            if let tag = tagList.tags.first(where: { $0.id == tagFilter }) {
                // The filter says so where the rows are, so a shorter list never looks like missing files.
                HStack(spacing: Alpine.Space.s2) {
                    Text("Showing only").font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted)
                    TagPill(tag: tag, selected: true)
                    Spacer()
                    Button("Show all") { tagFilter = nil }.font(Theme.Text.callout.weight(.semibold)).foregroundStyle(Alpine.primary)
                }
                .padding(.horizontal, Alpine.Space.s1)
            }
        }
        .textCase(nil)
    }

    /* Rows, or what stands in for them: loading, a failure, offline, empty, filtered out, no match. */
    @ViewBuilder private var content: some View {
        if problemShown {
            problemState.bareRow(top: Alpine.Space.s12)
        } else if store.folders[folderId] == nil {
            // Made or queued during a slow first listing: on screen already, above the skeleton.
            ForEach(pending) { item in PendingItemRow(item: item).itemRow() }
            // Made here and confirmed while the first listing is still out: real rows, merged into it when it lands.
            ForEach(children) { item in row(item) }
            ForEach(0 ..< 6, id: \.self) { index in SkeletonRow(index: index).itemRow() }
        } else if children.isEmpty && unreadable.isEmpty && pending.isEmpty {
            emptyState.bareRow(top: Alpine.Space.s12)
        } else {
            ForEach(pending) { item in PendingItemRow(item: item).itemRow() }
            ForEach(children) { item in row(item) }
            ForEach(unreadable) { item in UnreadableRow(item: item, told: store.mayPutRight(item)).contextMenu { unreadableItems(item).menuItems() }.itemRow() }
        }
    }

    /* Tiles, or the same stand-ins: skeleton tiles while loading, the list's states otherwise. */
    @ViewBuilder private var grid: some View {
        if problemShown {
            problemState.padding(.top, Alpine.Space.s12)
        } else if store.folders[folderId] == nil {
            LazyVGrid(columns: Self.tileColumns, spacing: Self.tileGap) {
                ForEach(pending) { item in PendingItemTile(item: item) }
                ForEach(children) { item in tile(item) }
                ForEach(0 ..< 6, id: \.self) { index in SkeletonTile(index: index) }
            }
        } else if children.isEmpty && unreadable.isEmpty && pending.isEmpty {
            emptyState.padding(.top, Alpine.Space.s12)
        } else {
            LazyVGrid(columns: Self.tileColumns, spacing: Self.tileGap) {
                ForEach(pending) { item in PendingItemTile(item: item) }
                ForEach(children) { item in tile(item) }
                ForEach(unreadable) { item in UnreadableTile(item: item, told: store.mayPutRight(item)).tilePreview().contextMenu { unreadableItems(item).menuItems() } }
            }
            .padding(.bottom, Alpine.Space.s4)
        }
    }

    @ViewBuilder private var problemState: some View {
        switch store.folderProblems[folderId] {
        case _ where waitsForDrive:
            UnloadedView()
        case .failed:
            // No reason given: without a connection it is `.notOnPhone`, and this may be a folder deleted, or access ended.
            EmptyStateView(title: "This folder couldn’t be opened") {
                Button("Try again") { Task { await store.refresh(folder: folderId) } }.buttonStyle(PrimaryCapsuleStyle())
            }
        case .notOnPhone:
            EmptyStateView(title: "Not opened on this phone yet",
                           message: "It opens when you’re back online.")
        case .family(let words):
            EmptyStateView(title: "This folder couldn’t be opened", message: words) {
                Button("Try again") { Task { await store.reopenFamilyFolder(folderId) } }.buttonStyle(PrimaryCapsuleStyle())
            }
        case .removed:
            // The web's words for a family space someone was removed from (family-space.tsx).
            EmptyStateView(title: "You’re not in this family", message: "It may have ended, or someone removed you.")
        case nil:
            EmptyView()
        }
    }

    @ViewBuilder private var emptyState: some View {
        if searching {
            EmptyStateView(title: "No results for “\(query)”")
        } else if let tag = filteredOutTag {
            EmptyStateView(title: "Nothing tagged \(tag.name)")
        } else if !can.upload {
            EmptyStateView(title: "Nothing here yet")
        } else {
            EmptyStateView(title: "Nothing here yet") {
                Button("Add files") { showingImporter = true }.buttonStyle(PrimaryCapsuleStyle())
            }
        }
    }

    /* Asked once what waits for the folder is known. */
    private func askDeleteForever(_ item: UnreadableItem) {
        let token = deletingForever.begin(), session = store.sessionKey
        Task {
            let loss = await store.waitingLoss(with: item)
            if session == store.sessionKey { deletingForever.counted((item, loss, nil), token) }
        }
    }

    /* Refused for files that came in since, it is where it was: asked again here, about it as it is now. */
    private func deleteForever(_ item: UnreadableItem, _ told: [WaitingTold]) {
        Task {
            await store.deleteForever(item, in: folderId, waiting: told) { item, again in
                onScreen && deletingForever.follow((item, .of(again.refusal.waiting), again))
            }
        }
    }

    /* All that can be done with an item that doesn't open here, where this person may change what is in the folder. */
    @ViewBuilder private func unreadableItems(_ item: UnreadableItem) -> some View {
        if can.change && !selecting {
            let aside = item.isAside && store.mayPutRight(item)
            if aside {
                Button("Try again", systemImage: "arrow.clockwise") { Task { await store.tryAgain(item, in: folderId) } }
                    .disabled(store.tryingAgain.contains(item.id))
            }
            Button("Move to Trash", systemImage: "trash", role: .destructive) { Task { await store.trash(item, in: folderId) } }
            if aside, item.opensNowhere {
                Button("Delete forever", systemImage: "trash.slash", role: .destructive) { askDeleteForever(item) }
            }
        }
    }

    /* A tile does what its row does: open, toggle while selecting, and the row's menu on a long press. */
    @ViewBuilder private func tile(_ item: Opened) -> some View {
        if selecting {
            let picked = selection.contains(item.id)
            Button {
                // While this selection's Move to Trash runs, taps that would change it are ignored.
                guard !trashingSelection else { return }
                if picked { selection.remove(item.id) } else { selection.insert(item.id) }
            } label: {
                NodeTile(item: item, selected: picked)
                    .background {
                        // The row's selected tint, just outside the tile.
                        if picked { NodeTile.halo.fill(Alpine.tint).padding(-Alpine.Space.s1) }
                    }
            }
            .buttonStyle(.plain)
        } else if item.isFolder {
            NavigationLink(value: item) { NodeTile(item: item) }
                .buttonStyle(.plain)
                .tilePreview()
                .nodeActions(item, action: $action, store: store, inFolder: true)
        } else {
            // Offline, a file that isn't on this phone won't open: it dims.
            let away = store.offline && !store.isKept(item)
            Button { open(item) } label: { NodeTile(item: item).opacity(away ? 0.5 : 1) }
                .buttonStyle(.plain)
                .tilePreview()
                .nodeActions(item, action: $action, store: store, inFolder: true)
        }
    }

    @ViewBuilder private func row(_ item: Opened) -> some View {
        if selecting {
            // Our own selection rows: List's edit-mode selection never took taps here.
            let picked = selection.contains(item.id)
            Button {
                // While this selection's Move to Trash runs, taps that would change it are ignored.
                guard !trashingSelection else { return }
                if picked { selection.remove(item.id) } else { selection.insert(item.id) }
            } label: {
                NodeRow(item: item, selected: picked, location: searching ? store.location(of: item) : nil)
            }
            .buttonStyle(.plain)
            .itemRow(selected: picked)
        } else if item.isFolder {
            NavigationLink(value: item) { NodeRow(item: item, location: searching ? store.location(of: item) : nil) }
                .nodeActions(item, action: $action, store: store, inFolder: true)
                .itemRow(item: item)
        } else {
            // Offline, a file that isn't on this phone won't open: it dims.
            let away = store.offline && !store.isKept(item)
            Button { open(item) } label: { NodeRow(item: item, location: searching ? store.location(of: item) : nil).opacity(away ? 0.5 : 1) }
                .buttonStyle(.plain)
                .nodeActions(item, action: $action, store: store, inFolder: true)
                .itemRow(item: item)
        }
    }

    /* Select all and Done while selecting; otherwise Add and More. */
    @ViewBuilder private var headerActions: some View {
        if selecting {
            let all = !children.isEmpty && selection.count == children.count
            Button { selection = all ? [] : Set(children.map(\.id)) } label: { HeaderWord(text: all ? "Deselect all" : "Select all") }
                .disabled(trashingSelection)
            Button { endSelecting() } label: { HeaderWord(text: "Done") }
                .disabled(trashingSelection)
        } else if removed {
            // Removed from its family: nothing to view, sort, select or add here.
            EmptyView()
        } else {
            // A folder you can only view takes nothing new.
            if can.upload {
                Menu { addItems.menuItems() } label: { HeaderIcon(symbol: "plus") }
                    .accessibilityLabel("Add")
            }
            Menu { moreItems.menuItems() } label: {
                // A filter in force shows here too, besides the line above the rows.
                HeaderIcon(symbol: tagFilter == nil ? "ellipsis" : "line.3.horizontal.decrease")
            }
            .accessibilityLabel("View, sort, filter and select")
        }
    }

    /* What can be added here (Home's + adds the same), then a paste while the clipboard holds items. */
    @ViewBuilder private var addItems: some View {
        AddItems(importer: $showingImporter, folder: $showingFolder, photos: $showingPhotos, camera: $showingCamera, scan: $showingScanner,
                 newFolder: can.newFolder ? { Rename.newFolder(in: folderId, named: title, store: store) } : nil)
        if let clip = store.clipboard, let first = clip.items.first, store.canPaste(into: folderId) {
            Section {
                Button(clip.items.count > 1 ? "Paste \(clip.items.count) items" : "Paste “\(first.name)”", systemImage: "doc.on.clipboard") {
                    Task { await store.paste(into: folderId) }
                }
            }
        }
    }

    /* Select, then list or grid, then the order with its direction spelled out, then the tags used here. */
    @ViewBuilder private var moreItems: some View {
        if can.select {
            Section {
                Button("Select", systemImage: "checkmark.circle") { selecting = true }
                    .disabled(children.isEmpty)
            }
        }
        Section("View") {
            ForEach(FolderLayout.allCases, id: \.self) { choice in
                Toggle(choice.label, isOn: Binding(get: { layout == choice }, set: { _ in layout = choice }))
            }
        }
        Section("Sort by") {
            ForEach(SortKey.allCases, id: \.self) { key in
                Toggle(isOn: Binding(get: { sortKey == key }, set: { _ in
                    // The active key again reverses it; a new key starts the way people expect it.
                    if sortKey == key { sortAscending.toggle() } else { sortKey = key; sortAscending = key.startsAscending }
                })) {
                    Text(key.label)
                    if sortKey == key { Text(key.direction(ascending: sortAscending)) }
                }
            }
        }
        Section("Show only") {
            // Only the tags this folder's items carry.
            let here = Set((store.folders[folderId] ?? []).map(\.id))
            let folderTags = tagList.tags.filter { tag in !here.isDisjoint(with: tagList.nodes(with: tag.id)) }
            if folderTags.isEmpty { Text("No tags in this folder") }
            ForEach(folderTags) { tag in
                Toggle(tag.name, isOn: Binding(get: { tagFilter == tag.id }, set: { _ in tagFilter = tagFilter == tag.id ? nil : tag.id }))
            }
        }
    }

    private func endSelecting() {
        selecting = false
        selection = []
    }

    /* This selection's Move to Trash is under way (only its own ids count, not another tab's single trash). */
    private var trashingSelection: Bool { !selection.isDisjoint(with: store.trashingIds) }

    private func open(_ item: Opened) {
        store.sawRestored(item)
        Opener.open(item, store: store) { viewing = $0 }
    }
}

/* Placeholder rows while a folder or Home's Recent loads, the shape of the real ones. VoiceOver says the first as "Loading". */
struct SkeletonRow: View {
    let index: Int

    var body: some View {
        HStack(spacing: Alpine.Space.s3) {
            RoundedRectangle(cornerRadius: 8).fill(Alpine.ink.opacity(0.07)).frame(width: Theme.mark, height: Theme.mark)
            VStack(alignment: .leading, spacing: 6) {
                Capsule().fill(Alpine.ink.opacity(0.07)).frame(width: CGFloat(170 - (index * 37) % 70), height: 11)
                Capsule().fill(Alpine.ink.opacity(0.05)).frame(width: 90, height: 9)
            }
            Spacer()
        }
        .frame(minHeight: Theme.row)
        .accessibilityElement()
        .accessibilityLabel("Loading")
        .accessibilityHidden(index > 0)
    }
}

/* What + adds, most used first: files, a folder of them, photos, a photo taken now, a scanned document, a new folder. A folder's menu and Home's share it. */
struct AddItems: View {
    @Binding var importer: Bool
    @Binding var folder: Bool
    @Binding var photos: Bool
    @Binding var camera: Bool
    @Binding var scan: Bool
    /* Nil where no folder can be made (a family folder a key change hasn't reached yet): no New folder, and no Upload folder, which makes one. */
    let newFolder: (() -> Void)?

    var body: some View {
        Button("Upload files", systemImage: "doc.badge.plus") { importer = true }
        if newFolder != nil { Button("Upload folder", systemImage: "arrow.up.folder") { folder = true } }
        // A picker inside a menu never presents; a button and a modifier do.
        Button("Upload photos", systemImage: "photo.badge.plus") { photos = true }
        Button("Take photo", systemImage: "camera") { camera = true }
        Button("Scan document", systemImage: "doc.viewfinder") { scan = true }
        if let newFolder { Button("New folder", systemImage: "folder.badge.plus", action: newFolder) }
    }
}

/* "You, Sam and Priya can open everything in this folder." Manage opens the share sheet. */
struct AccessBanner: View {
    let text: String
    var link = false
    let manage: (() -> Void)?

    var body: some View {
        // Centred on the text, however many lines it takes, as on Android and the web.
        HStack(spacing: Alpine.Space.s3) {
            // A folder anyone with its link can open shows the link icon; people only, the people icon.
            Image(systemName: link ? "link" : "person.2").foregroundStyle(Alpine.primary).accessibilityHidden(true)
                .frame(width: 24)
            Text(text).font(Theme.Text.callout).foregroundStyle(Alpine.ink).frame(maxWidth: .infinity, alignment: .leading)
            if let manage {
                Button("Manage", action: manage).font(Theme.Text.callout.weight(.semibold)).foregroundStyle(Alpine.primary)
                    .buttonStyle(.borderless)
            }
        }
        .padding(.horizontal, Alpine.Space.s4).padding(.vertical, Alpine.Space.s3)
        .background(Alpine.surface, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .alpineCardEdge(RoundedRectangle(cornerRadius: 22, style: .continuous))
    }
}

/*
 * The bar while selecting: the system's bottom bar in the tab bar's place, as Files and Photos have it. iOS lays the
 * five out as icons; each keeps its word as its accessible name (Share, Move, Copy, More, Move to Trash, the web's and
 * Android's), shown on a long press at the largest text sizes.
 */
private struct SelectBar: ToolbarContent {
    let store: DriveStore
    let items: [Opened]
    /* What every selected item allows (FolderCapabilities); nothing while none is selected. Worked out once, by the caller. */
    let can: FolderCapabilities?
    /* This selection's Move to Trash is under way: the bar stays, pending, with the selection, until the last request answers. */
    let trashing: Bool
    @Binding var action: NodeAction?
    @Binding var moving: Bool
    let done: () -> Void

    private var one: Opened? { items.count == 1 ? items.first : nil }

    var body: some ToolbarContent {
        ToolbarItemGroup(placement: .bottomBar) {
            Button("Share", systemImage: "person.badge.plus") {
                if let item = items.first { action = .share(item) }
                done()
            }
            .disabled(one == nil || can?.share != true || trashing)
            Spacer()
            Button("Move", systemImage: "folder") { moving = true }
                .disabled(can?.change != true || trashing)
            Spacer()
            Button("Copy", systemImage: "doc.on.doc") {
                // The paste bar that appears is the confirmation; a notice would only cover it.
                store.copy(items)
                done()
            }
            .disabled(can?.copy != true || trashing)
            Spacer()
            Menu("More", systemImage: "ellipsis") { more.menuItems() }
                .disabled(items.isEmpty || trashing)
            Spacer()
            if trashing {
                // Pending in the button's place until the last request answers.
                ProgressView().accessibilityLabel("Moving to Trash")
            } else {
                Button("Move to Trash", systemImage: "trash", role: .destructive) {
                    let picked = items
                    Task {
                        await store.trash(picked)
                        done()
                    }
                }
                .tint(Alpine.danger)
                .disabled(can?.change != true)
            }
        }
    }

    @ViewBuilder private var more: some View {
        let one = one, can = can
        Button("Send a copy", systemImage: "square.and.arrow.up") { if let one { action = .sendCopy(one) }; done() }
            .disabled(one == nil || one?.isFolder == true || can?.open != true)
        Button("Rename", systemImage: "pencil") { if let one { Rename.ask(one, store: store) }; done() }
            .disabled(one == nil || can?.change != true)
        Button("Tags", systemImage: "tag") { if let one { action = .tags(one) }; done() }
            .disabled(one == nil || can?.tags != true)
        Button("Colour", systemImage: "paintpalette") { action = .colour(items); done() }
            .disabled(items.contains { !$0.isFolder } || can?.change != true)
        // Convert, then One PDF: every one an image a PDF takes, in a folder this person may add to.
        Menu("Convert", systemImage: "photo.on.rectangle") {
            Button("Format or size", systemImage: "photo") { action = .convert(items); done() }
            Button("One PDF", systemImage: "doc.richtext") { action = .onePdf(items); done() }
        }
        .disabled(!items.allSatisfy(ImagesPdf.takes) || can?.editTools != true)
        // Edit pages: every one a PDF (several are merged), in a folder this person may add to.
        Button("Edit pages", systemImage: "square.stack") { action = .editPages(items); done() }
            .disabled(!items.allSatisfy(PdfPages.takes) || can?.editTools != true)
        // Extract: one zip, in a folder this person may add to.
        Button("Extract", systemImage: "archivebox") { if let one { action = .extract(one) }; done() }
            .disabled(one.map { !Extract.takes($0) } ?? true || can?.editTools != true)
        // Compress: any selection, into a zip in the folder they are in, where this person may add one.
        Button("Compress", systemImage: "doc.zipper") { action = .compress(items); done() }
            .disabled(!Compress.takes(items) || can?.editTools != true)
    }
}

/* What is on the clipboard, and Paste, or the reason it can't go here. One bar on both phones. */
private struct PasteBar: View {
    let text: String
    let reason: String?
    let paste: () -> Void
    let clear: () -> Void

    var body: some View {
        HStack(spacing: Alpine.Space.s3) {
            Image(systemName: "doc.on.clipboard").foregroundStyle(Alpine.inkMuted).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 1) {
                Text(text).font(Theme.Text.callout.weight(.semibold)).foregroundStyle(reason == nil ? Alpine.ink : Alpine.inkMuted).lineLimit(1)
                if let reason { Text(reason).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted).lineLimit(1) }
            }
            Spacer(minLength: 0)
            if reason == nil {
                Button("Paste", action: paste).buttonStyle(PrimaryCapsuleStyle()).controlSize(.small)
            }
            Button(action: clear) { Image(systemName: "xmark").font(.body.weight(.semibold)).foregroundStyle(Alpine.inkMuted).frame(width: 40, height: 40) }
                .buttonStyle(.plain).accessibilityLabel("Clear clipboard")
        }
        .padding(.leading, Alpine.Space.s4).padding(.trailing, 6).padding(.vertical, 6)
        .glassEffect(.regular, in: .capsule)
        .highContrastEdge(Capsule())
        .padding(.horizontal, Alpine.Space.s4).padding(.bottom, Alpine.Space.s2)
    }
}

/* How a folder shows its items: rows, or tiles with bigger pictures. The raw values are what AppStorage keeps. */
enum FolderLayout: String, CaseIterable {
    case list, grid

    var label: String { self == .list ? "List" : "Grid" }
}

private extension View {
    /* The long-press preview: the tile on the screen's ground with a little room around it, the selected tint's shape. */
    func tilePreview() -> some View {
        self.padding(Alpine.Space.s1)
            .background(Alpine.ground)
            .contentShape(.contextMenuPreview, NodeTile.halo)
            .padding(-Alpine.Space.s1)
    }
}

extension View {
    /* The system's search field under the bar, always showing, as Apple's Files has it; none where `title` is nil. */
    @ViewBuilder func folderSearch(_ title: String?, text: Binding<String>, focused: FocusState<Bool>.Binding) -> some View {
        if let title {
            searchable(text: text, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search in \(title)")
                .searchFocused(focused)
        } else {
            self
        }
    }
}
