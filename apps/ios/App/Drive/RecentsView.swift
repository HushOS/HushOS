import HushOSKit
import QuickLook
import SwiftUI

/*
 * Home: the title with Add (into the top folder), what is on this phone (once something is), then
 * Recent with, once a tag exists, the tags row. A folder in Recent opens on top
 * of Home. Search (which finds things by kind: "photos") and Account have their own tabs.
 */
/* A tag in one place's list: the same id or name in two places is two tags. */
struct TagKey: Hashable {
    let workspace: String?
    let tagId: String
}

struct HomeView: View {
    @Environment(DriveStore.self) private var store
    @Environment(\.dynamicTypeSize) private var typeSize
    /* The tabs have finished appearing (MainView): a notice's tap that opened the app pushes its page only then. */
    let appeared: Bool
    @State private var loaded = false
    /* The tag Recent is narrowed to, with the place whose list it is in (nil workspace: My files). */
    @State private var tagFilter: TagKey?
    @State private var tagged: [Opened] = []
    @State private var managingTags = false
    @State private var action: NodeAction?
    @State private var viewing: Opened?
    @State private var showingImporter = false
    @State private var showingFolder = false
    @State private var showingPhone = false
    @State private var showingPhotos = false
    @State private var showingCamera = false
    @State private var showingScanner = false

    private var rows: [Opened] {
        guard let tagFilter else { return store.recents }
        // A family folder's tag whose place went (a removal, a fork, the session ended) shows nothing of it.
        return tagPlaceOpen(tagFilter) ? tagged : []
    }

    /* Whether the place a tag filter's list is in is still one this phone shows (My files always is). */
    private func tagPlaceOpen(_ key: TagKey) -> Bool {
        guard let workspace = key.workspace else { return true }
        return store.tagPlaces.contains { $0.workspace == workspace }
    }

    /* The items under `key`, shown only while it is still the filter (a later tap, a cleared family, keeps them out). */
    private func lookUp(_ key: TagKey) {
        Task {
            guard let found = await store.items(tagged: key.tagId, in: key.workspace), tagFilter == key, tagPlaceOpen(key) else { return }
            tagged = found
        }
    }

    private var heading: String {
        if let tag = filteredTag { return tag.name }
        return "Recent"
    }

    /* What is kept here, read from the phone's record once for a drawing (`body`) and passed on: a kept folder may hold thousands. */
    private struct Kept {
        let files: Set<String>
        let count: Int
        let folders: Int
        var isEmpty: Bool { count == 0 && folders == 0 }
        var label: String { count == 0 ? OnThisPhoneView.folders(folders) : OnThisPhoneView.files(count) }
    }

    private var keptNow: Kept {
        _ = store.offlineVersion
        let files = Offline.entries()
        return Kept(files: Set(files.map(\.id)), count: files.count, folders: Offline.keptFolders().count)
    }

    /* The tag Recent is narrowed to, as its list holds it now. */
    private var filteredTag: Tag? {
        guard let tagFilter else { return nil }
        return store.registry(in: tagFilter.workspace).tags.first { $0.id == tagFilter.tagId }
    }

    /* The places whose lists hold any tag, in the tag views' order. */
    private var placesWithTags: [DriveStore.TagPlace] {
        store.tagPlaces.filter { !store.registry(in: $0.workspace).tags.isEmpty }
    }

    /* A brand-new account: nothing recent, nothing in the top folder, no tags (a family's included), nothing kept. */
    private func firstRun(_ kept: Kept) -> Bool {
        guard loaded, store.recentsRead, store.recents.isEmpty, placesWithTags.isEmpty, kept.isEmpty, let root = store.rootId else { return false }
        return store.folders[root]?.isEmpty == true && store.unreadable[root] == nil
    }

    var body: some View {
        let kept = keptNow
        NavigationStack {
            List {
                // Another device is asking this one to confirm it's you: said first, with the way to answer.
                if let asked = ApprovalInbox.shared.prompts.first {
                    Section {
                        ApprovalRow(text: StepWords.approvalWaiting) { ApprovalInbox.shared.answer(asked) }
                    }
                }
                if firstRun(kept) {
                    Section {
                        EmptyStateView(title: "Nothing here yet") {
                            Button { showingImporter = true } label: { Label("Upload files", systemImage: "doc.badge.plus").frame(maxWidth: .infinity) }
                                .buttonStyle(PrimaryCapsuleStyle())
                                .frame(maxWidth: 280)
                        }
                        .bareRow(top: Alpine.Space.s8)
                    } header: {
                        // Only with something in it: an empty header would push the first card down past the
                        // list's own first-section margin, which Files, Shared and Account start at.
                        if store.offline { top }
                    }
                } else {
                    if !kept.isEmpty {
                        Section {
                            NavigationLink { OnThisPhoneView() } label: { onThisPhone(kept) }.itemRow()
                        } header: {
                            // Only with something in it: an empty header would push the first card down past the
                            // list's own first-section margin, which Files, Shared and Account start at.
                            if store.offline { top }
                        }
                    }
                    Section {
                        ForEach(rows) { item in row(item, kept: kept) }
                        if loaded && rows.isEmpty { emptyRecent.bareRow(top: Alpine.Space.s4) }
                    } header: {
                        VStack(alignment: .leading, spacing: Alpine.Space.s3) {
                            if store.offline && kept.isEmpty { OfflineCapsule() }
                            recentHeader
                        }
                        .textCase(nil)
                        .listRowInsets(EdgeInsets(top: Alpine.Space.s2, leading: 0, bottom: Alpine.Space.s3, trailing: 0))
                    }
                }
            }
            .listStyle(.insetGrouped)
            .alpineGrouped()
            .environment(\.defaultMinListRowHeight, 1) // Item rows set their own 56pt; furniture rows keep their own height.
            .listSectionSpacing(Alpine.Space.s4)
            .screenChrome(title: "Home", root: true) { addMenu }
            .navigationDestination(for: Opened.self) { folder in
                FolderView(folderId: folder.id, title: folder.name)
            }
            // A tap on "“Lisbon” is on this phone".
            .navigationDestination(isPresented: $showingPhone) { OnThisPhoneView() }
            .onChange(of: appeared ? TransferNotices.shared.opening : nil, initial: true) { _, target in
                // Never under an open editor: the shell holds it until the editor answers (MainView, DriveStore.whenEditorAllows).
                guard target == .phone, !store.editorOpen else { return }
                TransferNotices.shared.opening = nil
                showingPhone = true
            }
            .refreshable {
                await store.refreshRecents()
                await store.refreshSharing()
                // Each place's list, a family's as much as one's own: others tag in it too.
                for place in store.tagPlaces { await store.refreshTags(in: place.workspace) }
                if let key = tagFilter, let found = await store.items(tagged: key.tagId, in: key.workspace), tagFilter == key, tagPlaceOpen(key) { tagged = found }
            }
            .nodeActionSheets(action: $action, store: store)
            .fileViewer($viewing, among: rows, store: store)
            .uploadFlow(into: store.rootId, importer: $showingImporter, folder: $showingFolder, photos: $showingPhotos, camera: $showingCamera, scan: $showingScanner)
            .sheet(isPresented: $managingTags) { TagManagerSheet().environment(store) }
            // The filter's place gone (its family cleared, or the session over): the filter and what it found go too.
            .onChange(of: store.tagPlaces.map(\.workspace)) {
                if let key = tagFilter, !tagPlaceOpen(key) { tagFilter = nil; tagged = [] }
            }
            .onChange(of: store.sessionKey) { tagFilter = nil; tagged = [] }
            // Its tag deleted, here or by someone else in the family: Recent again, never an empty list under no tag.
            .onChange(of: tagFilter.map { store.registry(in: $0.workspace).standing($0.tagId) == nil }) { _, gone in
                if gone == true { tagFilter = nil; tagged = [] }
            }
            .task(id: store.sessionKey) {
                let root = await store.loadRoot()
                // Recent from this phone's copy first, before the top folder's listing and the server.
                await store.showRecentsFromDevice()
                if let root, store.folders[root] == nil { await store.refresh(folder: root) }
                await store.refreshRecents()
                await store.refreshTags()
                loaded = true
            }
            // Each family folder's own list, as the families' checks open their folders: the tags row grows as they arrive.
            .task(id: store.tagPlaces.compactMap(\.workspace)) {
                for place in store.tagPlaces where place.workspace != nil { await store.refreshTags(in: place.workspace) }
            }
        }
        // Recent's rows on screen: the drive's first rows, if Home is where it opened (DriveStore's FirstRows).
        .onChange(of: rows.isEmpty, initial: true) { _, empty in
            if !empty { FirstRows.shown("Recent") }
        }
    }

    /* The title with Add, then the offline line: the furniture above On this phone. */
    private var top: some View {
        VStack(alignment: .leading, spacing: Alpine.Space.s3) {
            if store.offline { OfflineCapsule() }
        }
        .textCase(nil)
        .listRowInsets(EdgeInsets(top: Alpine.Space.s2, leading: 0, bottom: Alpine.Space.s3, trailing: 0))
    }

    /* Files' + menu, adding into the top folder; what is added leads Recent once the list catches up. */
    @ViewBuilder private var addMenu: some View {
        if let root = store.rootId {
            Menu {
                Group {
                    AddItems(importer: $showingImporter, folder: $showingFolder, photos: $showingPhotos, camera: $showingCamera, scan: $showingScanner) {
                        Rename.newFolder(in: root, named: "Files", store: store)
                    }
                }.menuItems()
            } label: { HeaderIcon(symbol: "plus") }
            .accessibilityLabel("Add")
        }
    }

    /* "Recent" (or the tag) as a section title, with the tags under it. */
    private var recentHeader: some View {
        VStack(alignment: .leading, spacing: Alpine.Space.s3) {
            Text(heading).font(Theme.Text.title).foregroundStyle(Alpine.ink)
                .padding(.horizontal, Alpine.Space.s1)
                .accessibilityAddTraits(.isHeader)
            if !placesWithTags.isEmpty { tagsRow }
        }
    }

    /* One row that scrolls to the screen's edges, Manage its last chip. */
    private var tagsRow: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                let places = placesWithTags
                // Each place's tags together; named by place once there is more than one (same names stay apart).
                ForEach(places) { place in
                    if places.count > 1 {
                        Text(place.title).font(Theme.Text.footnote.weight(.semibold)).foregroundStyle(Alpine.inkMuted)
                            .padding(.leading, place == places.first ? 0 : Alpine.Space.s2)
                    }
                    ForEach(store.registry(in: place.workspace).tags) { tag in
                        let key = TagKey(workspace: place.workspace, tagId: tag.id)
                        Button {
                            tagFilter = tagFilter == key ? nil : key
                            tagged = []
                            if let tagFilter { lookUp(tagFilter) }
                        } label: {
                            TagPill(tag: tag, selected: tagFilter == key)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(places.count > 1 ? "\(tag.name), \(place.title)" : tag.name)
                    }
                }
                // In the action colour, so it never reads as a tag.
                Button { managingTags = true } label: {
                    Text("Manage").font(.footnote.weight(.semibold)).foregroundStyle(Alpine.primary)
                        .padding(.horizontal, 10).padding(.vertical, 4).frame(minHeight: 28)
                        .background(Alpine.surface, in: Capsule())
                        .overlay(Capsule().strokeBorder(Alpine.rule, lineWidth: 1))
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Manage tags")
            }
            .padding(.vertical, 1)
        }
        .chipRowClip()
        .padding(.horizontal, Alpine.Space.s1)
    }

    /* Once something is kept here: how many files. What they add up to is on its page (`OnThisPhoneView.total`). */
    private func onThisPhone(_ kept: Kept) -> some View {
        HStack(spacing: Alpine.Space.s3) {
            Image(systemName: "iphone").font(.system(size: 17, weight: .medium)).foregroundStyle(Alpine.onTint)
                .frame(width: Theme.mark, height: Theme.mark).background(Alpine.tint, in: Circle())
                .accessibilityHidden(true)
            // The count goes under the name at the largest text sizes, where the two no longer fit beside each other.
            let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2)) : AnyLayout(HStackLayout())
            layout {
                Text("On this phone").font(Theme.Text.body).foregroundStyle(Alpine.ink)
                if !typeSize.isAccessibilitySize { Spacer(minLength: Alpine.Space.s2) }
                Text(kept.label)
                    .font(Theme.Text.body).foregroundStyle(Alpine.inkMuted)
            }
        }
        .frame(minHeight: Theme.row)
    }

    /* Nothing is called empty that wasn't read: when the server refuses the drive, its message stands alone. */
    @ViewBuilder private var emptyRecent: some View {
        if let tag = filteredTag {
            if store.recentsRead || taggedNothing(tag) { EmptyStateView(title: "Nothing tagged \(tag.name)") }
        } else if store.recentsRead {
            EmptyStateView(title: "No recent files yet")
        }
    }

    /* The tag's own list names no item: known without reading any. */
    private func taggedNothing(_ tag: Tag) -> Bool { store.registry(in: tagFilter?.workspace).nodes(with: tag.id).isEmpty }

    @ViewBuilder private func row(_ item: Opened, kept: Kept) -> some View {
        // Offline, a file that isn't on this phone won't open: it dims and says so.
        let away = store.offline && !item.isFolder && !kept.files.contains(item.id)
        if item.isFolder {
            NavigationLink(value: item) { NodeRow(item: item, recent: true) }
                .nodeActions(item, action: $action, store: store)
                .itemRow(item: item)
        } else {
            Button {
                store.sawRestored(item)
                Opener.open(item, store: store) { viewing = $0 }
            } label: {
                NodeRow(item: item, note: away ? "Not on this phone" : nil, recent: true).opacity(away ? 0.5 : 1)
            }
            .buttonStyle(.plain)
            .nodeActions(item, action: $action, store: store)
            .itemRow(item: item)
        }
    }
}

/*
 * The one Trash: My files' and, for someone in a family, the family folders' beside it (TrashPlace), the same screen over
 * either. What differs is the place's: its rows, the words about the family, and the rows in folders this phone can't
 * change, which offer nothing, take no part in a selection and stay through Empty Trash, as the line under the list says.
 */
struct TrashView: View {
    @Environment(DriveStore.self) private var store
    /* The family's, while this person is in one. */
    @State private var family = false
    @State private var confirmEmpty = false
    /* Picking rows to restore or delete together, as Files picks them. */
    @State private var selecting = false
    @State private var selection: Set<String> = []
    @State private var confirmDelete = false
    /* One row's Delete forever, asked first (swipe and menu alike). */
    @State private var deleting: TrashRow?
    /* The row tapped: its sheet with Restore and Delete forever. */
    @State private var opened: TrashRow?

    private var place: TrashPlace { family ? store.trashFamily.map { .family($0.id) } ?? .mine : .mine }
    private var state: DriveStore.TrashState { store.trashes[place] ?? DriveStore.TrashState() }
    private var plan: EmptyTrashPlan { EmptyTrashPlan(state.list, refused: store.trashRefused) }

    /*
     * Select all and Done while selecting; otherwise only Select, as Files' and Photos' Recently
     * Deleted have it. Emptying is Empty Trash in the bottom bar that selecting shows, never a red
     * word up here beside the title.
     */
    @ViewBuilder private var trashActions: some View {
        let rows = plan.changeable
        if selecting {
            let all = !rows.isEmpty && selection.count == rows.count
            Button { selection = all ? [] : Set(rows.map(\.id)) } label: { HeaderWord(text: all ? "Deselect all" : "Select all") }
            Button { endSelecting() } label: { HeaderWord(text: "Done") }
        } else if state.emptying == nil, !rows.isEmpty {
            Button { selecting = true } label: { HeaderWord(text: "Select") }
        }
    }

    private var title: String { selecting && !selection.isEmpty ? "\(selection.count) selected" : "Trash" }

    private func endSelecting() {
        selecting = false
        selection = []
    }

    /* "Back to Work", or why it goes to the top instead: Android's words, the board's. */
    private func restoreDetail(_ row: TrashRow) -> String? {
        if row.parentTrashed { return "Its folder “\(store.wasIn(row) ?? "its folder")” is in the Trash too." }
        return store.wasIn(row).map { "Back to \($0)" }
    }

    /* "Restore", or "Restore to Files" when its own folder is in the Trash too. */
    private func restoreTitle(_ row: TrashRow) -> String { row.parentTrashed ? "Restore to \(store.trashTop(row).name)" : "Restore" }

    private func restore(_ row: TrashRow) {
        let place = place
        Task { await store.restore([row], in: place) }
    }

    var body: some View {
        let state = state, plan = plan
        List { Section { Group {
            if state.list.rows.isEmpty {
                if let problem = state.problem {
                    EmptyStateView(title: "The Trash couldn’t be opened", message: "\(problem) Nothing in it has been deleted.") {
                        Button { Task { await retry() } } label: { Text("Try again") }.buttonStyle(SecondaryCapsuleStyle())
                    }
                    .bareRow(top: Alpine.Space.s12)
                } else if state.loaded && state.list.isEmpty {
                    EmptyStateView(title: "Trash is empty", message: TrashWords.empty).bareRow(top: Alpine.Space.s12)
                } else if !state.loaded {
                    ProgressView().frame(maxWidth: .infinity).bareRow(top: Alpine.Space.s12)
                }
            }
            ForEach(state.list.rows) { row in trashRow(row, state) }
            // Nothing listed to select, yet something in it: what doesn't open here, which Empty Trash takes.
            if plan.changeable.isEmpty, state.emptying == nil, TrashWords.empties(plan, in: place) {
                asking(Button("Empty Trash", role: .destructive) { confirmEmpty = true }.foregroundStyle(Alpine.danger), plan)
            }
        }
        .alpineRow() } header: {
            // Read as the picker and notes it holds, not folded into one heading with no name.
            header(state).accessibilityElement(children: .contain).accessibilityRemoveTraits(.isHeader)
        } footer: {
            // Why some rows offer nothing and stay, or why some folders' Trash is missing.
            if let stays = TrashWords.stays(plan) { Text(stays).foregroundStyle(Alpine.inkMuted) }
        } }
        .alpineGrouped()
        .listStyle(.insetGrouped)
        // How many are picked, in the title as Files says it, rather than squeezed between the bar's two words.
        .navigationTitle(title)
        .screenChrome(title: title) { trashActions }
        // While picking, Done ends it; Back would leave with a selection made.
        .navigationBarBackButtonHidden(selecting)
        .refreshable {
            // A pull asks the server: the catalogue alone may not know yet.
            await store.sync()
            await store.refreshTrash(place)
        }
        .onChange(of: plan.changeable.map(\.id)) { _, ids in
            // Rows restored or deleted, here or elsewhere, and rows this phone can't change any more, leave the selection.
            selection.formIntersection(ids)
            if ids.isEmpty { selecting = false }
        }
        // The other list, or the family gone from this phone: nothing asked for in the last one is answered in this one.
        .onChange(of: place) { old, _ in
            endSelecting()
            confirmEmpty = false
            confirmDelete = false
            deleting = nil
            opened = nil
            store.trashes[old]?.restoreProblem = nil
        }
        // Selecting, the system's bottom bar takes the tab bar's place, as in Files' and Photos' Recently Deleted.
        .toolbar(selecting ? .hidden : .automatic, for: .tabBar)
        .toolbar { if selecting { selectionBar(state, plan) } }
        .alert(deleting.map { "Delete “\($0.item.name)” forever?" } ?? "", isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } })) {
            Button("Cancel", role: .cancel) { deleting = nil }
            Button("Delete forever", role: .destructive) {
                let place = place
                if let row = deleting { Task { await store.purge([row], in: place) } }
                deleting = nil
            }
        } message: {
            Text(deleting.map { TrashWords.delete([$0], in: place) } ?? "")
        }
        .sheet(item: $opened) { row in
            TrashItemSheet(row: row, title: restoreTitle(row), detail: restoreDetail(row)) {
                opened = nil
                restore(row)
            } delete: {
                opened = nil
                deleting = row
            }
            .environment(store)
        }
        .onDisappear { store.trashes[place]?.restoreProblem = nil }
        .task(id: loadKey) {
            await store.refreshTrash(place)
            // The other list too, so switching shows it at once.
            if let group = store.trashFamily?.id { await store.refreshTrash(family ? .mine : .family(group)) }
        }
    }

    /* Read again under a new session, on the other list, and as the family's folders open here or stop opening. */
    private var loadKey: [String] {
        let areas = store.trashFamily.flatMap { store.familyShown[$0.id] }?.areas.map { "\($0.workspaceId):\($0.openable)" } ?? []
        return ["\(store.sessionKey)", "\(place)", "\(store.trashFamily.flatMap { store.familyStates[$0.id] } == nil)"] + areas
    }

    private func retry() async {
        // What stopped the family's may be the family itself: checked again first.
        if place != .mine { await store.refreshFamilies(force: true) }
        await store.refreshTrash(place)
    }

    @ViewBuilder private func header(_ state: DriveStore.TrashState) -> some View {
        VStack(alignment: .leading, spacing: Alpine.Space.s3) {
            if store.offline { OfflineCapsule() }
            if let group = store.trashFamily {
                Picker("Whose Trash", selection: $family) {
                    Text("My files").tag(false)
                    Text(group.name.trimmingCharacters(in: .whitespaces).isEmpty ? "Family" : group.name).tag(true)
                }
                .pickerStyle(.segmented)
            }
            if let emptying = state.emptying {
                // The count and a bar while the rows go one by one.
                VStack(alignment: .leading, spacing: Alpine.Space.s2) {
                    HStack {
                        Text("Emptying the Trash…").font(Theme.Text.callout.weight(.semibold)).foregroundStyle(Alpine.ink)
                        Spacer()
                        Text("\(emptying.done) of \(emptying.total)").font(Theme.Text.callout.monospacedDigit()).foregroundStyle(Alpine.inkMuted)
                    }
                    ProgressView(value: emptying.total == 0 ? 1 : Double(emptying.done) / Double(emptying.total)).tint(Alpine.primary)
                }
                .padding(.horizontal, Alpine.Space.s1)
                .accessibilityElement(children: .combine)
            } else if !state.list.rows.isEmpty {
                Text(TrashWords.kept).font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted)
                    .padding(.horizontal, Alpine.Space.s1)
            }
            if let problem = state.restoreProblem {
                RestoreProblemBanner(problem: problem) {
                    let place = place
                    Task { await store.restore(problem.failed.map(\.row), in: place) }
                } dismiss: {
                    store.trashes[place]?.restoreProblem = nil
                }
            }
        }
        .textCase(nil)
        .listRowInsets(EdgeInsets(top: Alpine.Space.s2, leading: 0, bottom: Alpine.Space.s3, trailing: 0))
    }

    @ViewBuilder private func trashRow(_ row: TrashRow, _ state: DriveStore.TrashState) -> some View {
        // Mid-way through a restore or delete, or while the whole trash empties, a row takes no second action;
        // only the row being deleted or restored spins.
        let spinning = state.working.contains(row.id)
        let working = state.emptying != nil || spinning
        let failed = state.restoreProblem?.failed.contains { $0.row.id == row.id } == true
        let note = spinning && state.emptying != nil ? "Deleting forever…" : failed ? "Couldn’t be restored" : store.trashLine(row)
        if store.trashRefused(row) != nil {
            NodeRow(item: row.item, note: note, access: false).itemRow()
        } else if selecting {
            let picked = selection.contains(row.id)
            Button {
                if picked { selection.remove(row.id) } else { selection.insert(row.id) }
            } label: {
                NodeRow(item: row.item, note: note, working: spinning, selected: picked, access: false, noteIsProblem: failed)
            }
            .buttonStyle(.plain)
            .disabled(working)
            .itemRow(selected: picked)
        } else {
            Button { opened = row } label: {
                NodeRow(item: row.item, note: note, working: spinning, access: false, noteIsProblem: failed)
            }
            .buttonStyle(.plain)
            .disabled(working)
            // One action at each edge: Restore from the leading edge, Delete forever from the trailing one. No full
            // swipe on either: in a family's Trash a restore is everyone's, and deleting for good is asked first.
            .swipeActions(edge: .leading, allowsFullSwipe: false) {
                SwipeAction("Restore", symbol: "arrow.uturn.backward") { restore(row) }
            }
            .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                if row.mayDelete { SwipeAction("Delete forever", symbol: "trash.slash", fill: Alpine.dangerFill) { deleting = row } }
            }
            .contextMenu {
                Group {
                    // Where it goes, under the action, as the board's menu says it.
                    Button { restore(row) } label: {
                        Label {
                            Text(restoreTitle(row))
                            Text(restoreDetail(row) ?? "")
                        } icon: { Image(systemName: "arrow.uturn.backward") }
                    }
                    if row.mayDelete { Button("Delete forever", systemImage: "trash.slash", role: .destructive) { deleting = row } }
                }.menuItems()
            }
            .itemRow()
        }
    }

    /* The button that empties the Trash, with what it asks first. */
    private func asking(_ button: some View, _ plan: EmptyTrashPlan) -> some View {
        button.confirmationDialog(TrashWords.emptyTitle(plan, in: place), isPresented: $confirmEmpty, titleVisibility: .visible) {
            Button("Empty Trash", role: .destructive) {
                let place = place
                endSelecting()
                Task { await store.emptyTrash(in: place) }
            }
        } message: {
            Text(TrashWords.emptying(plan, in: place))
        }
    }

    /*
     * The bar Files and Photos show in Recently Deleted, in the system's bottom bar: with nothing picked it acts on
     * everything (Restore all, Empty Trash), with rows picked on those; the title says how many. Once acted on, select
     * mode ends, as in Files, and the notice says how it went. Words, not icons: the web's and Android's.
     */
    @ToolbarContentBuilder private func selectionBar(_ state: DriveStore.TrashState, _ plan: EmptyTrashPlan) -> some ToolbarContent {
        let all = selection.isEmpty
        let picked = plan.changeable.filter { selection.contains($0.id) }
        let deletable = picked.filter(\.mayDelete)
        let off = plan.changeable.isEmpty || !state.working.isEmpty || state.emptying != nil
        ToolbarItem(placement: .bottomBar) {
            Button(all ? "Restore all" : "Restore") {
                let place = place
                endSelecting()
                Task { await store.restore(all ? plan.changeable : picked, in: place) }
            }
            .disabled(off)
        }
        ToolbarSpacer(.flexible, placement: .bottomBar)
        if all ? TrashWords.empties(plan, in: place) : !deletable.isEmpty { ToolbarItem(placement: .bottomBar) {
            asking(Button(all ? "Empty Trash" : "Delete forever", role: .destructive) {
                if all { confirmEmpty = true } else { confirmDelete = true }
            }.tint(Alpine.danger), plan)
            // On the button, so iOS 26's popover points at it, not at the top of the list.
            .confirmationDialog(
                deletable.count == 1 ? "Delete this item forever?" : "Delete \(deletable.count) items forever?",
                isPresented: $confirmDelete, titleVisibility: .visible
            ) {
                Button("Delete forever", role: .destructive) {
                    let place = place
                    endSelecting()
                    Task { await store.purge(deletable, in: place) }
                }
            } message: {
                Text(TrashWords.delete(picked: picked, in: place))
            }
            .disabled(off)
        } }
    }
}

/*
 * Manage tags: every tag in every list this phone can open, a section per place (My files, then each
 * family folder as "<family> › <folder>"; tags with the same name in two places are two tags). Tap a dot
 * for the eight swatches or a custom colour, tap a name or swipe to rename, swipe to remove. Removing says
 * how many items lose the tag and asks once; the items themselves are never touched. A family folder this
 * phone may only read shows its tags and changes none.
 */
struct TagManagerSheet: View {
    @Environment(DriveStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    /* The name being typed for a new tag, by place. */
    @State private var newNames: [String: String] = [:]
    @State private var picking: PlacedTag?
    @State private var removing: PlacedTag?
    @State private var custom: Color = Alpine.primary

    /* A tag with the place whose list it is in. */
    struct PlacedTag: Identifiable {
        let place: DriveStore.TagPlace
        let tag: Tag
        var id: String { "\(place.id)/\(tag.id)" }
    }

    var body: some View {
        NavigationStack {
            List {
                let places = store.tagPlaces
                ForEach(places) { place in section(place, titled: places.count > 1) }
            }
            .listStyle(.insetGrouped)
            .alpineGrouped()
            .navigationTitle("Tags")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
            .sheet(item: $picking) { placed in
                NavigationStack {
                    Form {
                        Section {
                            ColorPicker("Custom colour", selection: $custom, supportsOpacity: false).alpineRow()
                        } footer: {
                            if placed.place.workspace == nil { Text("Shown on the tag everywhere, only to you.").foregroundStyle(Alpine.inkMuted) }
                        }
                    }
                    .alpineGrouped()
                    .navigationTitle("Custom colour")
                    .navigationSubtitle(Text(placed.tag.name))
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) { Button("Cancel") { picking = nil } }
                        ToolbarItem(placement: .confirmationAction) {
                            Button("Apply") {
                                let hex = TagColour.hex(custom)
                                picking = nil
                                Task { await store.editTags(in: placed.place.workspace) { registry in registry.recolour(placed.tag.id, to: hex) } }
                            }
                        }
                    }
                }
                .presentationDetents([.medium])
            }
            .alert(removing.map { "Remove “\($0.tag.name)”?" } ?? "", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } })) {
                Button("Cancel", role: .cancel) { removing = nil }
                Button("Remove tag", role: .destructive) {
                    guard let placed = removing else { return }
                    removing = nil
                    Task {
                        await store.editTags(in: placed.place.workspace) { registry in registry.remove(placed.tag.id) }
                        store.notify("“\(placed.tag.name)” removed")
                    }
                }
            } message: {
                if let placed = removing {
                    let count = store.registry(in: placed.place.workspace).nodes(with: placed.tag.id).count
                    let list = placed.place.workspace == nil ? "your list" : "the family’s list"
                    Text("It comes off \(count) \(count == 1 ? "item" : "items") and leaves \(list). The items themselves aren’t touched.")
                }
            }
        }
        .task {
            for place in store.tagPlaces { await store.refreshTags(in: place.workspace) }
        }
    }

    @ViewBuilder private func section(_ place: DriveStore.TagPlace, titled: Bool) -> some View {
        let tags = store.registry(in: place.workspace).tags
        Section {
            if place.writable {
                HStack {
                    TextField("New tag", text: Binding(get: { newNames[place.id] ?? "" }, set: { newNames[place.id] = $0 }))
                        .submitLabel(.done).onSubmit { create(in: place) }.foregroundStyle(Alpine.ink)
                    Button("Add") { create(in: place) }.fontWeight(.semibold)
                        .disabled((newNames[place.id] ?? "").trimmingCharacters(in: .whitespaces).isEmpty)
                }
                .alpineRow()
            }
            if tags.isEmpty, store.tagsRead(in: place.workspace) { Text("No tags yet. Tags group items across folders.").foregroundStyle(Alpine.inkMuted).alpineRow() }
            ForEach(tags) { tag in row(PlacedTag(place: place, tag: tag)) }
        } header: {
            if titled { Text(place.title) }
        } footer: {
            if place.workspace == nil {
                Text("Tags are only for you: people you share with never see them. Tap a dot for its colour. Swipe a tag to rename or remove it.").foregroundStyle(Alpine.inkMuted)
            } else if !place.writable {
                Text("These tags can’t be changed on this phone right now.").foregroundStyle(Alpine.inkMuted)
            }
        }
    }

    @ViewBuilder private func row(_ placed: PlacedTag) -> some View {
        let tag = placed.tag
        let workspace = placed.place.workspace
        HStack(spacing: Alpine.Space.s3) {
            if placed.place.writable {
                Menu {
                    Group {
                        Section("Colour for \(tag.name)") {
                            ForEach(TagRegistry.offered, id: \.self) { preset in
                                Button { Task { await store.editTags(in: workspace) { registry in registry.recolour(tag.id, to: preset) } } } label: {
                                    if tag.colour == preset { Label(TagColour.label(preset), systemImage: "checkmark") } else { Text(TagColour.label(preset)) }
                                }
                            }
                        }
                        Button("Custom colour", systemImage: "paintpalette") { custom = TagColour.swiftUI(tag.colour); picking = placed }
                    }.menuItems()
                } label: {
                    TagDot(tag: tag, size: 18).frame(width: 32, height: 32).contentShape(Circle())
                }
                .accessibilityLabel("Colour for \(tag.name): \(TagColour.label(tag.colour))")
            } else {
                TagDot(tag: tag, size: 18).frame(width: 32, height: 32)
            }
            Button { rename(placed) } label: {
                HStack {
                    Text(tag.name).foregroundStyle(Alpine.ink)
                    Spacer()
                    let count = store.registry(in: workspace).nodes(with: tag.id).count
                    Text(count == 1 ? "1 item" : "\(count) items").font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(!placed.place.writable)
        }
        // One action at each edge: Rename from the leading edge, Remove (asked first) from the trailing one.
        .swipeActions(edge: .leading) {
            if placed.place.writable { SwipeAction("Rename", symbol: "pencil") { rename(placed) } }
        }
        .swipeActions(edge: .trailing) {
            if placed.place.writable { SwipeAction("Remove", symbol: "trash", fill: Alpine.dangerFill) { removing = placed } }
        }
        .alpineRow()
    }

    private func rename(_ placed: PlacedTag) {
        guard placed.place.writable else { return }
        let tag = placed.tag
        let workspace = placed.place.workspace
        let others = store.registry(in: workspace).tags.filter { $0.id != tag.id }.map(\.name)
        TextPrompt.present(title: "Rename tag", message: nil, text: tag.name, placeholder: "Name", action: "Rename", selectStem: false,
                           validate: { name in
                               let clean = name.trimmingCharacters(in: .whitespaces)
                               if clean.isEmpty { return "Enter a name." }
                               return others.contains { $0.caseInsensitiveCompare(clean) == .orderedSame } ? "You already have a tag called “\(clean)”." : nil
                           }) { name in
            Task { await store.editTags(in: workspace) { registry in try registry.rename(tag.id, to: name) } }
        }
    }

    private func create(in place: DriveStore.TagPlace) {
        let name = newNames[place.id] ?? ""
        guard place.writable, !name.trimmingCharacters(in: .whitespaces).isEmpty else { return }
        newNames[place.id] = ""
        Task { await store.editTags(in: place.workspace) { registry in _ = try registry.add(name: name) } }
    }
}

/*
 * What is on this phone: the files kept here so they open without a connection.
 * Touch and hold for Send a copy, Show in folder, or Remove from this phone,
 * which leaves the file in HushOS.
 */
struct OnThisPhoneView: View {
    @Environment(DriveStore.self) private var store
    @State private var action: NodeAction?
    /* The kept file Quick Look shows. */
    @State private var preview: Offline.Entry?
    /* A kept zip with only its offline record: opened in the archive viewer from its copy. */
    @State private var keptArchive: Offline.Entry?
    @State private var viewing: Opened?
    @State private var showing: Opened?
    /* The opened items behind the rows, for a full row and Send a copy. */
    @State private var items: [Offline.KeptID: Opened] = [:]
    /* Kept folders that can't be opened just now (a family or a share not checked since HushOS started): their files are listed here themselves. */
    @State private var closed: Set<Offline.KeptID> = []
    @Environment(\.dismiss) private var dismissView

    static func files(_ count: Int) -> String { count == 1 ? "1 file" : "\(count) files" }
    static func folders(_ count: Int) -> String { count == 1 ? "1 folder" : "\(count) folders" }

    /* "1 folder · 3 files · 1.2 GB" (Android's words): everything kept here, the files kept with a folder too, the size left out when an entry never recorded one. */
    private var total: String {
        _ = store.offlineVersion
        let all = Offline.entries(), sizes = all.compactMap(\.size)
        var parts: [String] = []
        if !keptFolders.isEmpty { parts.append(Self.folders(keptFolders.count)) }
        if !all.isEmpty { parts.append(Self.files(all.count)) }
        if sizes.count == all.count, !all.isEmpty { parts.append(formatBytes(Int64(sizes.reduce(0, +)))) }
        return parts.joined(separator: " · ")
    }

    private var note: some View {
        Text("\(total)\nThese open without a connection.")
            .font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted)
    }

    /* Files kept on their own; those kept with a folder are counted on the folder's row, and reached through it while it opens. */
    private var entries: [Offline.Entry] {
        _ = store.offlineVersion
        let folders = Offline.keptFolders().map(\.keptID).filter { !closed.contains($0) }
        return Offline.entries().filter { entry in
            guard let folder = entry.folderId.map({ Offline.KeptID(id: $0, workspaceId: entry.workspaceId, family: entry.groupId) }) else { return true }
            return !folders.contains { $0.isSame(folder) }
        }
    }

    private var keptFolders: [Offline.KeptFolder] {
        _ = store.offlineVersion
        return Offline.keptFolders()
    }

    /* "12 files · 340 MB", or what is happening while the folder's files come down. */
    private func folderLine(_ folder: Offline.KeptFolder) -> String {
        let files = Offline.entries(of: folder)
        if case .fetching = store.keptState(folder.keptID) { return files.isEmpty ? "Keeping on this phone…" : "\(files.count) kept so far…" }
        let count = files.count == 1 ? "1 file" : "\(files.count) files"
        let size = files.compactMap(\.size).reduce(0, +)
        let failed = Offline.keepFailures(in: folder.keptID).count
        let base = files.isEmpty ? "No files yet" : "\(count) · \(formatBytes(Int64(size)))"
        // Android's words, so both apps say the same.
        guard failed > 0 else { return base }
        return base + " · " + (failed == 1 ? "1 file couldn’t be kept" : "\(failed) files couldn’t be kept")
    }

    var body: some View {
        List {
            if entries.isEmpty && keptFolders.isEmpty {
                EmptyStateView(title: "Nothing on this phone yet",
                               message: "Choose Keep on this phone in a file’s menu.")
                    .bareRow(top: Alpine.Space.s20)
            } else {
                if !keptFolders.isEmpty {
                    Section {
                        ForEach(keptFolders, id: \.keptID) { folder in
                            Button {
                                Task { if let opened = await store.vault.row(of: folder.keptID) ?? store.known(folder.id, in: folder.workspaceId) { showing = opened } }
                            } label: {
                                HStack(spacing: Alpine.Space.s3) {
                                    FolderGlyph().frame(width: Theme.mark * 0.9, height: Theme.mark * 0.9 * 46 / 56).frame(width: Theme.mark, height: Theme.mark)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(folder.name).font(Theme.Text.body).foregroundStyle(Alpine.ink).lineLimit(1)
                                        Text("\(KeptMark.text) \(Text(folderLine(folder)).foregroundStyle(Alpine.inkMuted))")
                                            .font(Theme.Text.footnote).lineLimit(1)
                                    }
                                    Spacer(minLength: 0)
                                    if case .fetching = store.keptState(folder.keptID) { ProgressView().controlSize(.small) }
                                    Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(Alpine.inkMuted)
                                }
                                .frame(minHeight: Theme.row).contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .contextMenu {
                                Group {
                                    Button("Remove from this phone", systemImage: "iphone.slash", role: .destructive) { removeFolder(folder) }
                                }.menuItems()
                            }
                            .swipeActions { SwipeAction("Remove from this phone", symbol: "iphone.slash", role: .destructive, fill: Alpine.dangerFill) { removeFolder(folder) } }
                            .itemRow()
                        }
                    } header: {
                        SectionTitle("Folders")
                    } footer: {
                        if entries.isEmpty { note }
                    }
                }
                if !entries.isEmpty {
                Section {
                    // Each by its own drive: an own file and a share's may have one id.
                    ForEach(entries, id: \.keptID) { entry in
                        row(entry)
                            .contextMenu {
                                Group {
                                    // A kept file is still a file: the whole item menu, plus the way to its folder.
                                    if let item = items[entry.keptID] {
                                        if let parent = item.node.parentId, let folder = store.known(parent, in: item.node.workspaceId) ?? store.known(parent) {
                                            Button("Show in folder", systemImage: "folder") { showing = folder }
                                            Divider()
                                        }
                                        NodeMenu(item: item, action: $action)
                                    } else {
                                        // Kept from a share or a family folder this session hasn't opened: dropping the copy is all it can do.
                                        Button("Remove from this phone", systemImage: "iphone.slash", role: .destructive) { remove(entry) }
                                    }
                                }.menuItems()
                            }
                            .swipeActions { SwipeAction("Remove from this phone", symbol: "iphone.slash", role: .destructive, fill: Alpine.dangerFill) { remove(entry) } }
                            .itemRow()
                    }
                } header: {
                    if !keptFolders.isEmpty { SectionTitle("Files") }
                } footer: {
                    note
                }
                }
            }
        }
        .listStyle(.insetGrouped)
        .alpineGrouped()
        .environment(\.defaultMinListRowHeight, 1) // Item rows set their own 56pt; furniture rows keep their own height.
        .listSectionSpacing(Alpine.Space.s3)
        .navigationTitle("On this phone")
        .screenChrome(title: "On this phone")
        .navigationDestination(item: $showing) { folder in
            FolderView(folderId: folder.id, title: folder.id == store.rootId ? "Files" : folder.name, isRoot: folder.id == store.rootId)
        }
        .nodeActionSheets(action: $action, store: store)
        .quickLookPreview(Binding(get: { preview.map(Offline.file(for:)) }, set: { if $0 == nil { preview = nil } }))
        .fullScreenCover(item: $keptArchive) { entry in KeptArchiveViewer(entry: entry).environment(store) }
        .fileViewer($viewing, among: entries.compactMap { items[$0.keptID] }, store: store)
        .task(id: "\(store.offlineVersion)-\(store.catalogueVersion)") {
            var shut: Set<Offline.KeptID> = []
            for folder in keptFolders where await store.vault.row(of: folder.keptID) == nil && store.known(folder.id, in: folder.workspaceId) == nil { shut.insert(folder.keptID) }
            closed = shut
            var found: [Offline.KeptID: Opened] = [:]
            for entry in entries { if let item = await store.vault.row(of: entry.keptID) { found[entry.keptID] = item } }
            items = found
        }
    }

    @ViewBuilder private func row(_ entry: Offline.Entry) -> some View {
        Button {
            if let item = items[entry.keptID] ?? store.everything.first(where: { store.keptID($0).isSame(entry.keptID) }) { Opener.open(item, store: store) { viewing = $0 } }
            // Kept from a share or a family folder this session hasn't opened: the copy on the phone is all there is. A zip opens as its list,
            // read from that copy by range into memory; anything else in QuickLook.
            else if ArchiveEntries.handles(name: entry.name, mime: entry.mime) { keptArchive = entry }
            else { show(entry) }
        } label: {
            if let item = items[entry.keptID] {
                NodeRow(item: item, note: entry.size.map { formatBytes(Int64($0)) })
            } else {
                // Kept from a share or a family folder this session hasn't opened: the name and size are all the phone knows.
                HStack(spacing: Alpine.Space.s3) {
                    PageGlyph(label: (entry.name as NSString).pathExtension.uppercased().nilIfEmpty, name: entry.name)
                        .frame(width: Theme.mark * 0.66, height: Theme.mark * 0.66 * 54 / 44).frame(width: Theme.mark, height: Theme.mark)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(entry.name).font(Theme.Text.body).foregroundStyle(Alpine.ink).lineLimit(1)
                        if let size = entry.size { Text(formatBytes(Int64(size))).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted) }
                    }
                    Spacer(minLength: 0)
                }
                .frame(minHeight: Theme.row)
                .contentShape(Rectangle())
            }
        }
        .buttonStyle(.plain)
    }

    /* In Quick Look, until it is closed or its copy goes from this phone, whichever process took it. */
    private func show(_ entry: Offline.Entry) {
        preview = entry
        // Not the list's own task: the preview covers the list.
        Task {
            while preview == entry {
                try? await Task.sleep(for: .seconds(1))
                if preview == entry, !Offline.isKept(entry.keptID) { preview = nil }
            }
        }
    }

    private func removeFolder(_ folder: Offline.KeptFolder) {
        store.removeKeptFolder(folder.keptID, name: folder.name)
    }

    private func remove(_ entry: Offline.Entry) {
        Task { await store.removeKept(entry.keptID, in: items[entry.keptID]?.node.parentId) }
    }
}

private extension String {
    var nilIfEmpty: String? { isEmpty || count > 4 ? nil : self }
}

/* A trash row, identifiable for its sheet. */
/* Tapping a trashed row: what it is and where it was, Restore (or Restore to its place's top, with why), and Delete forever, which asks. */
private struct TrashItemSheet: View {
    @Environment(DriveStore.self) private var store
    let row: TrashRow
    /* Restore, as its place says it. */
    let title: String
    let detail: String?
    let restore: () -> Void
    let delete: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: Alpine.Space.s3) {
                FileMark(item: row.item, box: 48)
                VStack(alignment: .leading, spacing: 2) {
                    Text(row.item.name).font(Theme.Text.headline).foregroundStyle(Alpine.ink).lineLimit(1)
                    Text(store.trashLine(row)).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted).lineLimit(1)
                }
            }
            .padding(.horizontal, Alpine.Space.s6).padding(.top, Alpine.Space.s6).padding(.bottom, Alpine.Space.s3)
            Theme.divider.frame(height: 1).padding(.horizontal, Alpine.Space.s4)
            action(title, detail: detail, symbol: "arrow.uturn.backward", danger: false, run: restore)
            if row.mayDelete { action("Delete forever", detail: nil, symbol: "trash.slash", danger: true, run: delete) }
            Spacer(minLength: 0)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Alpine.ground)
        .presentationDetents([.height(row.mayDelete ? 250 : 190)])
        .presentationDragIndicator(.visible)
    }

    private func action(_ title: String, detail: String?, symbol: String, danger: Bool, run: @escaping () -> Void) -> some View {
        Button(action: run) {
            HStack(spacing: Alpine.Space.s4) {
                Image(systemName: symbol).font(.body.weight(.semibold)).frame(width: 24)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(Theme.Text.body)
                    if let detail { Text(detail).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted) }
                }
                Spacer(minLength: 0)
            }
            .foregroundStyle(danger ? Alpine.danger : Alpine.ink)
            .padding(.horizontal, Alpine.Space.s6).frame(minHeight: Theme.row).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

/*
 * A batch restore that partly failed, as the board draws it: it stays until dismissed,
 * saying what came back, what didn't and why, what to do, and where an orphan went.
 */
private struct RestoreProblemBanner: View {
    let problem: DriveStore.RestoreProblem
    let retry: () -> Void
    let dismiss: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Restored \(problem.restored) of \(problem.total)").font(.body.weight(.semibold)).foregroundStyle(Alpine.danger)
            Text(failedLine).font(Theme.Text.callout).foregroundStyle(Alpine.ink)
            if let movedLine { Text(movedLine).font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted) }
            HStack(spacing: Alpine.Space.s2) {
                Button("Try again", action: retry).buttonStyle(PrimaryCapsuleStyle())
                Button("Dismiss", action: dismiss).buttonStyle(SecondaryCapsuleStyle())
            }
            .padding(.top, Alpine.Space.s1)
        }
        .padding(Alpine.Space.s4)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Alpine.dangerSoft, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .highContrastEdge(RoundedRectangle(cornerRadius: 22, style: .continuous))
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(.isStaticText)
    }

    /* "“Old lease.pdf” couldn’t be restored because the connection dropped. Try again once you’re back online." */
    private var failedLine: String {
        let offline = problem.failed.contains { $0.reason == TransferWords.network }
        let why = offline ? " because the connection dropped. Try again once you’re back online." : ". " + (problem.failed.first?.reason ?? "Try again.")
        if problem.failed.count == 1 { return "“\(problem.failed[0].row.item.name)” couldn’t be restored" + why }
        return "\(problem.failed.count) items couldn’t be restored" + why
    }

    /* "“Budget 2025.xlsx” went back to Files, because its folder “Drafts” is still in the Trash." */
    private var movedLine: String? {
        guard let first = problem.moved.first else { return nil }
        if problem.moved.count == 1 {
            return "“\(first.item.name)” went back to \(first.top), because its folder" + (first.folder.map { " “\($0)”" } ?? "") + " is still in the Trash."
        }
        let top = Set(problem.moved.map(\.top)).count == 1 ? first.top : "their family folders"
        return "\(problem.moved.count) items went back to \(top), because their folders are still in the Trash."
    }
}

/* A kept zip with only its offline record, opened as its list from the copy on this phone: the viewer's header, the archive below. */
private struct KeptArchiveViewer: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(DriveStore.self) private var store
    let entry: Offline.Entry
    /* The kept file on its way to another app (Send a copy). */
    @State private var sending: URL?

    var body: some View {
        NavigationStack {
            ArchiveScreen(kept: Offline.file(for: entry), name: entry.name, workspace: entry.workspaceId, node: entry.id, family: entry.groupId, size: entry.size, mime: entry.mime)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button { dismiss() } label: { HeaderWord(text: "Done") }
                    }
                    ToolbarItem(placement: .principal) {
                        Text(entry.name).font(Theme.Text.callout.weight(.semibold)).foregroundStyle(Alpine.ink).lineLimit(1)
                    }
                    // The way on for a zip HushOS can't open (or one the person wants elsewhere): the kept file itself,
                    // as a drive row's Send a copy hands on its own.
                    ToolbarItem(placement: .primaryAction) {
                        Button(action: send) { HeaderIcon(symbol: "square.and.arrow.up") }
                            .accessibilityLabel("Send a copy")
                    }
                }
                .sheet(isPresented: Binding(get: { sending != nil }, set: { if !$0 { sending = nil } })) {
                    if let sending { ActivityView(url: sending) { self.sending = nil } }
                }
        }
    }

    /* Only while it may still leave: its folder not proven a family's, let go of or purged since, and the copy still there. */
    private func send() {
        let file = Offline.file(for: entry)
        guard ArchiveSessions.keptMayLeave(entry), FileManager.default.fileExists(atPath: file.path) else {
            store.notify(FamilyWords.openAgain)
            return
        }
        sending = file
    }
}
