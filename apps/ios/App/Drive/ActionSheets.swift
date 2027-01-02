import HushOSKit
import QuickLook
import SwiftUI
import UniformTypeIdentifiers

/*
 * The sheets the item menu opens (DESIGN.md): the Move picker,
 * Send a copy, Versions, Info and an item's Tags. Each says what happens in plain
 * words; none talks about keys or encryption.
 */

extension DriveStore {
    /* "Sam and anyone with the link": who besides you opens a shared item, in Android's words. */
    func whoCanOpen(_ sharedId: String) -> String? {
        guard let entry = sharing[sharedId], !entry.people.isEmpty || entry.links > 0 else { return nil }
        let who = Self.names(entry.people.map(Self.firstName) + (entry.links > 0 ? ["anyone with the link"] : []))
        return who.prefix(1).uppercased() + who.dropFirst()
    }
}

/* MARK: Move */

/*
 * One folder browser, starting where the item is. Crumbs go back; the top level lists
 * Files and the family folders this account can write in (a move between them is one server
 * step per file, `Vault.relocate`). A folder someone shared is offered only to items already in
 * it, and items in a share never leave it: across drives the server moves nothing into or out of
 * a share, so Copy is the route there (the web's Move dialog).
 */
struct MovePicker: View {
    @Environment(DriveStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let items: [Opened]
    /* The folder shown; nil until the start is known. */
    @State private var at: String?

    private var moving: Set<String> { Set(items.map(\.id)) }

    private var folders: [Opened] {
        guard let at else { return [] }
        return (store.folders[at] ?? []).filter { $0.isFolder && !moving.contains($0.id) }.sorted(by: Opened.byName)
    }

    /* The drive the items are in now: one's own, a family folder's, or a share's. */
    private var source: String? { items.first?.node.workspaceId.lowercased() }

    /* One's own files or a family folder: the places a move may cross between (the vault decides again when the own drive isn't known yet). */
    private func ownPlace(_ workspace: String) -> Bool {
        guard let mine = store.myWorkspace else { return true }
        return workspace.lowercased() == mine.lowercased() || store.familyAreaGroups[workspace.lowercased()] != nil
    }

    /* Items in someone's share: they move within it only. */
    private var inShare: Bool { source.map { !ownPlace($0) } ?? false }

    /* The share the items are in: the mount whose top folder is above them (two shares of one person's drive are two places). */
    private var itemsMount: String? {
        guard inShare, let first = items.first else { return nil }
        return store.mounts.folder(holding: first) { store.known($0)?.node.parentId }
    }

    /* Shared folders this account may write into, offered only to items already in that share. */
    private var sharedFolders: [ShareMount] {
        guard let itemsMount else { return [] }
        return store.mounts.filter { $0.share.role == "editor" && $0.root?.isFolder == true && $0.root?.id == itemsMount }
    }

    /* The drive of the folder shown. */
    private var destination: String? {
        guard let at else { return nil }
        if at == store.rootId { return store.myWorkspace }
        return store.workspace(ofFolder: at)
    }

    /* A move to another drive: between one's own files and a family folder only. */
    private var across: Bool {
        guard let destination, let source else { return false }
        return destination.lowercased() != source
    }

    private var refused: Bool { across && (inShare || destination.map { !ownPlace($0) } ?? false) }

    /* The folder shown takes what is moved in (FolderCapabilities.upload): a family folder only while this device may write there. */
    private var takes: Bool { at.map { store.capabilities(ofFolder: $0).upload } ?? false }

    /* From the top down to `at`: the folders a crumb can go back to. */
    private var trail: [(id: String, name: String)] {
        guard let at else { return [] }
        var chain: [(String, String)] = []
        var cursor: String? = at
        while let id = cursor, chain.count < 64 {
            if id == store.rootId { chain.append((id, "Files")); break }
            if let root = store.familyRoot(id) {
                // A family folder is reached from the top level, beside Files, as a shared folder is.
                chain.append((id, root.name))
                if let top = store.rootId { chain.append((top, "Files")) }
                break
            }
            if let mount = store.mounts.first(where: { $0.root?.id == id }), let root = mount.root {
                // A shared folder is reached from the top level, beside Files: going back lands there. Items in it stay in it.
                chain.append((id, root.name))
                if !inShare, let top = store.rootId { chain.append((top, "Files")) }
                break
            }
            guard let node = store.known(id) else { break }
            chain.append((id, node.name))
            cursor = node.node.parentId
        }
        return chain.reversed()
    }

    private var here: String { trail.last?.name ?? "Files" }

    /*
     * On a folder whose listing failed (gone, refused): back to the one above it, or to the top of where the items may move
     * (Files, or the share they are in: never Files from inside a share). With nowhere left (Files itself, a share's top
     * folder) it stays, said (`MoveRecovery`).
     */
    private func leaveUnavailable() {
        guard let current = at, store.folders[current] == nil, store.folderProblems[current] == .failed,
              let next = MoveRecovery.from(current, trail: trail.map(\.id), filesRoot: store.rootId, inShare: inShare, shareRoot: itemsMount)
        else { return }
        at = next
    }
    private var alreadyHere: Bool { items.allSatisfy { $0.node.parentId == at } }
    /* The folder shown couldn't be loaded: nothing is moved into it until it is. */
    private var notLoaded: Bool { at.map { store.folders[$0] == nil && (store.waitsForDrive($0) || store.folderProblems[$0] != nil) } ?? false }

    /* Who will be able to open what is moved, when the place is shared. */
    private var audience: String? {
        guard let at else { return nil }
        if let family = trail.lazy.compactMap({ store.familyRoot($0.id) }).first, !items.allSatisfy({ store.isFamily($0) }) {
            return "Everyone in \(family.family) will be able to open \(items.count == 1 ? "it" : "them") there."
        }
        if let mount = store.mounts.first(where: { mount in trail.contains { $0.id == mount.root?.id } }), let root = mount.root {
            return "Everyone who can open “\(root.name)” will be able to open it."
        }
        guard let shared = store.sharedAncestor(from: at), let who = store.whoCanOpen(shared) else { return nil }
        // Already shared the same way: nothing new to say.
        if items.allSatisfy({ item in item.node.parentId.flatMap { store.sharedAncestor(from: $0) } == shared }) { return nil }
        return "\(who) will be able to open \(items.count == 1 ? "it" : "them") there."
    }

    var body: some View {
        NavigationStack {
            List {
                if !trail.isEmpty { crumbs.bareRow(top: 0, bottom: Alpine.Space.s1) }
                Section {
                    if let at, store.folders[at] == nil, store.waitsForDrive(at) {
                        UnloadedView().alpineRow()
                    } else if let at, store.folders[at] == nil, store.folderProblems[at] != nil {
                        // Gone, or not to be listed now: said, never a spinner without end (`leaveUnavailable` moves on from it).
                        Text("This folder isn’t available.").font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted)
                            .frame(maxWidth: .infinity).padding(.vertical, Alpine.Space.s6).alpineRow()
                    } else if let at, store.folders[at] == nil {
                        ProgressView().frame(maxWidth: .infinity).listRowBackground(Alpine.surface)
                    } else if folders.isEmpty {
                        Text("No folders in here.").font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted)
                            .frame(maxWidth: .infinity).padding(.vertical, Alpine.Space.s6).alpineRow()
                    }
                    ForEach(folders) { folder in
                        Button { at = folder.id } label: {
                            pickerRow(folder, detail: store.whoCanOpen(folder.id), link: (store.sharing[folder.id]?.links ?? 0) > 0)
                        }
                            .buttonStyle(.plain).itemRow()
                    }
                }
                if at == store.rootId, !sharedFolders.isEmpty {
                    Section {
                        ForEach(sharedFolders) { mount in
                            if let root = mount.root {
                                Button { at = root.id } label: {
                                    pickerRow(root, detail: "From \(mount.share.granter.name.isEmpty ? mount.share.granter.email : mount.share.granter.name)")
                                }
                                .buttonStyle(.plain).itemRow()
                            }
                        }
                    } header: {
                        SectionTitle("Shared with you")
                    }
                }
                if at == store.rootId, !inShare, !store.writableFamilyRoots.isEmpty {
                    Section {
                        ForEach(store.writableFamilyRoots, id: \.id) { root in
                            Button { at = root.id } label: { familyRow(root.name, detail: root.family) }
                                .buttonStyle(.plain).itemRow()
                        }
                    } header: {
                        SectionTitle("Family folders")
                    }
                }
            }
            .listStyle(.insetGrouped)
            .alpineGrouped()
            .environment(\.defaultMinListRowHeight, 1)
            .navigationTitle("Move to")
            .navigationSubtitle(Text(items.count == 1 ? items[0].name : "\(items.count) items"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
            .safeAreaInset(edge: .bottom) {
                VStack(spacing: Alpine.Space.s2) {
                    if refused {
                        Text(Vault.shareMoveRefused).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted).multilineTextAlignment(.center)
                    } else if let audience, !alreadyHere {
                        Text(audience).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted).multilineTextAlignment(.center)
                    }
                    if across, !refused {
                        // What a move to another drive leaves behind, said before it starts (the web's Move dialog).
                        Text("Only the current version of each file moves. Earlier versions are deleted.").font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted)
                            .multilineTextAlignment(.center)
                    }
                    Button {
                        guard let at else { return }
                        let picked = items
                        let name = here
                        dismiss()
                        Task { await store.move(picked, to: at, named: name) }
                    } label: {
                        Text(alreadyHere ? "Already here" : "Move here").frame(maxWidth: .infinity)
                    }
                    .buttonStyle(PrimaryCapsuleStyle())
                    .disabled(alreadyHere || at == nil || refused || !takes || notLoaded)
                    .opacity(alreadyHere || refused || !takes || notLoaded ? 0.45 : 1)
                }
                .padding(.horizontal, Alpine.Space.s4).padding(.top, Alpine.Space.s3).padding(.bottom, Alpine.Space.s2)
                .background(Alpine.ground)
            }
            .task(id: at) {
                if at == nil { at = items.first?.node.parentId ?? store.rootId }
                if !store.mountsLoaded { await store.refreshMounts() }
                if let at, store.folders[at] == nil { await store.refresh(folder: at) }
                leaveUnavailable()
            }
            // A folder found gone after it was shown (a withdrawal took it away, and it was trashed or deleted meanwhile).
            .onChange(of: at.flatMap { store.folderProblems[$0] }) { leaveUnavailable() }
        }
        .presentationDetents([.large])
    }

    private var crumbs: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: Alpine.Space.s1) {
                if trail.count > 1 {
                    Button { at = trail.dropLast().last?.id } label: {
                        Image(systemName: "chevron.left").font(.body.weight(.semibold)).frame(width: 32, height: 32)
                    }
                    .accessibilityLabel("Up one folder")
                }
                ForEach(Array(trail.enumerated()), id: \.offset) { index, crumb in
                    if index > 0 { Image(systemName: "chevron.right").font(.caption).foregroundStyle(Alpine.inkMuted) }
                    if index == trail.count - 1 {
                        Text(crumb.name).font(Theme.Text.callout.weight(.semibold)).foregroundStyle(Alpine.ink)
                    } else {
                        Button(crumb.name) { at = crumb.id }.font(Theme.Text.callout).foregroundStyle(Alpine.primary)
                    }
                }
            }
            .padding(.horizontal, Alpine.Space.s1)
            .buttonStyle(.plain)
            .foregroundStyle(Alpine.primary)
        }
    }

    /* A family folder's top folder, whose row isn't in any listing. */
    private func familyRow(_ name: String, detail: String) -> some View {
        HStack(spacing: Alpine.Space.s3) {
            FolderGlyph().frame(width: Theme.mark * 0.9, height: Theme.mark * 0.9 * 46 / 56).frame(width: Theme.mark, height: Theme.mark)
            VStack(alignment: .leading, spacing: 2) {
                Text(name).font(Theme.Text.body).foregroundStyle(Alpine.ink).lineLimit(1)
                Text(detail).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted).lineLimit(1)
            }
            Spacer(minLength: 0)
            Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(Alpine.inkMuted)
        }
        .frame(minHeight: Theme.row)
        .contentShape(Rectangle())
    }

    private func pickerRow(_ folder: Opened, detail: String?, link: Bool = false) -> some View {
        HStack(spacing: Alpine.Space.s3) {
            FolderGlyph(folder: folder).frame(width: Theme.mark * 0.9, height: Theme.mark * 0.9 * 46 / 56).frame(width: Theme.mark, height: Theme.mark)
            VStack(alignment: .leading, spacing: 2) {
                Text(folder.name).font(Theme.Text.body).foregroundStyle(Alpine.ink).lineLimit(1)
                if let detail { AccessText.line(detail, link: link).font(Theme.Text.footnote).lineLimit(1) }
            }
            Spacer(minLength: 0)
            Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(Alpine.inkMuted)
        }
        .frame(minHeight: Theme.row)
        .contentShape(Rectangle())
    }
}

/* MARK: Send a copy */

/*
 * A short wait while the plain copy is prepared, saying once that whoever gets it can
 * open it without HushOS, then the system share sheet. A failure says what to do.
 */
struct SendCopySheet: View {
    @Environment(DriveStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let item: Opened
    var version: VersionListView? = nil
    /* The versions list it is sent from is told what was read again for it. */
    var onAsked: DriveStore.VersionsAsked? = nil
    @State private var failed = false
    @State private var attempt = 0

    /* It came through a link and can run on a computer: asked before anything of it is fetched. */
    private var leaving: Leaving { Leaving(item, version: version?.id) }
    private var asks: Bool { store.runAgreed.asks(leaving) }

    var body: some View {
        Group {
            if asks {
                VStack(spacing: Alpine.Space.s3) {
                    EmptyStateView(title: WayOut.send.title(item.name), message: RunAgreed.words(leaving))
                    HStack(spacing: Alpine.Space.s2) {
                        Button("Cancel") { dismiss() }.buttonStyle(SecondaryCapsuleStyle())
                        Button("Send a copy") { store.runAgreed.agree(leaving); attempt += 1 }.buttonStyle(PrimaryCapsuleStyle())
                    }
                }
                .padding(Alpine.Space.s4)
            } else if failed {
                VStack(spacing: Alpine.Space.s3) {
                    EmptyStateView(title: "Couldn’t prepare “\(item.name)”", message: "Check your connection and try again.")
                    HStack(spacing: Alpine.Space.s2) {
                        Button("Cancel") { dismiss() }.buttonStyle(SecondaryCapsuleStyle())
                        Button("Try again") { failed = false; attempt += 1 }.buttonStyle(PrimaryCapsuleStyle())
                    }
                }
                .padding(Alpine.Space.s4)
            } else {
                VStack(spacing: Alpine.Space.s3) {
                    FileMark(item: item, box: 52)
                    Text("Preparing a copy…").font(Theme.Text.headline).foregroundStyle(Alpine.ink)
                    Text("Whoever gets it can open it without HushOS.").font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted)
                        .multilineTextAlignment(.center)
                    ProgressView(value: store.opening[item.ref] ?? 0).tint(Alpine.primary)
                    Button { dismiss() } label: { Text("Cancel").frame(maxWidth: .infinity) }.buttonStyle(SecondaryCapsuleStyle())
                }
                .padding(.horizontal, Alpine.Space.s6).padding(.vertical, Alpine.Space.s4)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Alpine.ground)
        .presentationDetents([.height(300)])
        .task(id: attempt) {
            guard !asks else { return }
            let session = store.beginSession()
            do {
                // The row the copy is of, which may be another by now: it is asked about as it goes.
                var item = item
                let ready = try await store.fetch(item, version: version, renewed: onAsked, adopted: { item = $0 })
                guard !Task.isCancelled else { return }
                let going = Leaving(item, version: version?.id, file: ready.file)
                // The system share sheet on its own, once this one has gone, rather than a sheet inside a sheet.
                dismiss()
                Task { @MainActor in
                    // Wait for this sheet to finish going, then present from whatever is on top.
                    for _ in 0 ..< 30 {
                        try? await Task.sleep(for: .milliseconds(100))
                        if let top = TextPrompt.topController(), !top.isBeingDismissed, !top.isBeingPresented, !(top.presentingViewController != nil && top.view.window == nil) { break }
                    }
                    store.sendCopy(ready, as: going, in: session)
                }
            } catch {
                failed = true
            }
        }
        // Not tried again: what came down of it goes.
        .onDisappear { if failed { TemporaryCopies.brokeOff(nil) } }
    }
}

/* MARK: Versions */

/*
 * The current version and the earlier one, with the retention in one plain line. The
 * earlier version's menu: Preview, Restore, Send a copy, and Delete earlier version,
 * which asks first. Restoring holds the row in "Restoring…" until it is done.
 */
struct VersionsSheet: View {
    @Environment(DriveStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let item: Opened
    /* What was read last, for the list and for the one that is previewed. */
    @State private var place = VersionsOnScreen()
    @State private var loaded = false
    @State private var failure: String?
    @State private var restoring: String?
    @State private var deleting: VersionListView?
    @State private var previewing: Preview?
    @State private var sending: VersionListView?
    @State private var shown: Opened
    /* The list read again while a preview covers this. */
    @State private var asking: Task<Void, Never>?
    /* A family has said what it can of these versions: one it said nothing of isn't shown as if nothing were wrong with it. */
    @State private var judged = false

    init(item: Opened) {
        self.item = item
        _shown = State(initialValue: item)
    }

    static let retention = "Older versions stay here for 30 days."

    private var versions: [VersionListView] { place.shown?.versions ?? [] }
    private var sizes: [String: UInt64] { place.shown?.sizes ?? [:] }
    private var current: VersionListView? { versions.first(where: \.current) }

    /* What the list rests on, asked for once for each: whose it is, the file's row, whole (also a key with no new epoch, or its name), and whom this person trusts. */
    private struct Basis: Equatable {
        let session: ObjectIdentifier
        let node: NodeView
        let trust: Int
    }
    private var basis: Basis { Basis(session: store.sessionKey, node: (now.seen ?? item).node, trust: store.trustGeneration) }

    /* With the item as the drive has it now: the file can be replaced elsewhere while this is open. */
    private var now: VersionsOnScreen {
        var now = place
        for row in store.rows(of: item.ref) { now.saw(row) }
        return now
    }

    /* Restore and Delete earlier version: changes to the file (FolderCapabilities.change). */
    private var changes: Bool { store.capabilities(of: shown).change }
    private var earlier: [VersionListView] { versions.filter { !$0.current && $0.status == "ready" } }

    var body: some View {
        let now = now
        NavigationStack {
            List {
                if let failure {
                    Text(failure).foregroundStyle(Alpine.danger).alpineRow()
                }
                if let current {
                    Section {
                        versionRow(current, in: now, note: size(current)).itemRow()
                    } header: {
                        SectionTitle("Current version")
                    }
                }
                if loaded {
                    Section {
                        if earlier.isEmpty {
                            Text("Older versions stay here for 30 days.")
                                .font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted).padding(.vertical, Alpine.Space.s2).alpineRow()
                        }
                        ForEach(earlier) { version in
                            Menu {
                                Group {
                                    Button("Preview", systemImage: "eye") { previewing = Preview(first: version) }
                                    // Restoring or deleting one is a change: only where this person may change the file.
                                    if changes { Button("Restore", systemImage: "arrow.uturn.backward") { restore(version) } }
                                    Button("Send a copy", systemImage: "square.and.arrow.up") { sending = version }
                                    if changes && version.deletable {
                                        Divider()
                                        Button("Delete earlier version", systemImage: "trash", role: .destructive) { deleting = version }
                                    }
                                }.menuItems()
                            } label: {
                                versionRow(version, in: now, note: restoring == version.id ? "Restoring…" : earlierNote(version), menu: restoring == nil)
                            }
                            .disabled(restoring != nil)
                            .itemRow()
                        }
                    } header: {
                        SectionTitle(earlier.count > 1 ? "Earlier versions" : "Earlier version")
                    } footer: {
                        if !earlier.isEmpty { Text(Self.retention).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted) }
                    }
                } else {
                    ProgressView().frame(maxWidth: .infinity).listRowBackground(Color.clear)
                }
            }
            .listStyle(.insetGrouped)
            .alpineGrouped()
            .environment(\.defaultMinListRowHeight, 1)
            .navigationTitle("Versions")
            .navigationSubtitle(Text(item.name))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
            .alert("Delete the earlier version?", isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } })) {
                Button("Cancel", role: .cancel) { deleting = nil }
                Button("Delete version", role: .destructive) {
                    guard let version = deleting else { return }
                    deleting = nil
                    Task {
                        if await store.discardVersion(version, of: shown) {
                            store.notify("Earlier version of “\(item.name)” deleted")
                            await load()
                        }
                    }
                }
            } message: {
                if let deleting { Text("It’s deleted for good.") }
            }
            .sheet(item: $sending) { version in SendCopySheet(item: shown, version: version, onAsked: versionsAsked).environment(store) }
            .fullScreenCover(item: $previewing) { preview in
                let (item, version) = (place.shown?.item ?? shown, versions.first { $0.id == preview.id } ?? preview.first)
                FileViewer(items: [item], start: item, version: version, versions: now, versionNote: earlierBanner(version), onRestore: changes ? {
                    previewing = nil
                    restore(preview.picked(version))
                } : nil, onAsked: versionsAsked)
                // The sheet's own judging may have ended when this covered it.
                .task { if store.isUnjudged(version, of: item) { await store.judgeFamilyVersions(versions, of: item) } }
                .onChange(of: basis) {
                    asking?.cancel()
                    asking = Task { await load() }
                }
                .id(Record(node: item.node, copy: version.copyName))
                .environment(store)
            }
            // Again when the file's row is another one, and when whom this person trusts moves; what is listed,
            // previewed or asked stays meanwhile.
            .task(id: basis) { if previewing == nil { await load() } }
        }
    }

    private func versionRow(_ version: VersionListView, in now: VersionsOnScreen, note: String?, menu: Bool = false) -> some View {
        // Each version carries its own signature: an earlier one can be unverified when the current one is not.
        let (provenance, rechecking) = store.said(of: version, in: now, unjudged: judged)
        return HStack(spacing: Alpine.Space.s3) {
            FileMark(item: shown).opacity(version.current ? 1 : 0.7)
            VStack(alignment: .leading, spacing: 2) {
                Text(changedLabel(parseDate(version.createdAt)) ?? version.createdAt).font(Theme.Text.body).foregroundStyle(Alpine.ink)
                if let note { Text(note).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted).lineLimit(1) }
                if let provenance {
                    UnverifiedText.text(provenance).font(Theme.Text.footnote).lineLimit(1).accessibilityHint(provenance.explanation)
                } else if rechecking {
                    Text("Checking").font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted)
                }
            }
            // With a third line the text is taller than the row, and keeps off its edges.
            .padding(.vertical, provenance != nil || rechecking ? Alpine.Space.s2 : 0)
            Spacer(minLength: 0)
            if restoring == version.id {
                ProgressView().controlSize(.small)
            } else if menu {
                Image(systemName: "ellipsis").font(.body.weight(.semibold)).foregroundStyle(Alpine.primary)
                    .frame(width: 36, height: 36).background(Alpine.ink.opacity(0.06), in: Circle())
            }
        }
        .frame(minHeight: Theme.row)
        .contentShape(Rectangle())
    }

    private func size(_ version: VersionListView) -> String? {
        sizes[version.id].map { formatBytes(Int64($0)) } ?? version.plaintextSize.flatMap(Int64.init).map(formatBytes)
    }

    /* Days left: 30 from when it was replaced (its supersededAt), as the server counts them. */
    private func daysLeft(_ version: VersionListView) -> Int? {
        guard let replaced = parseDate(version.supersededAt) else { return nil }
        return max(0, 30 - Int(max(0, Date.now.timeIntervalSince(replaced)) / 86_400))
    }

    private func earlierNote(_ version: VersionListView) -> String {
        let days = daysLeft(version).map { " · deleted in \($0) \($0 == 1 ? "day" : "days")" } ?? ""
        return (size(version) ?? "") + days
    }

    private func earlierBanner(_ version: VersionListView) -> String {
        let replaced = parseDate(version.supersededAt).flatMap({ changedLabel($0) }).map { "Replaced \($0)" } ?? "Replaced"
        let days = daysLeft(version).map { "; it stays \($0) more \($0 == 1 ? "day" : "days")." } ?? "."
        return replaced + days
    }

    private func restore(_ version: VersionListView) {
        restoring = version.id
        Task {
            if let restored = await store.restoreVersion(version, of: shown) {
                shown = restored
                store.notify("Earlier version restored.")
            }
            await load()
            restoring = nil
        }
    }

    /* A version is about to be read, to be shown or sent: its file's versions, where they were read again for it, are the list's too. */
    private func versionsAsked() -> (ShownVersions?) -> Void {
        let ask = place.asked()
        return { now in
            guard show(now, ask), let now else { return }
            Task { await store.judgeFamilyVersions(now.versions, of: now.item) }
        }
    }

    /* What was asked for as `ask` ended with `now`, or without an answer. False where a newer one was answered before it. */
    @discardableResult private func show(_ now: ShownVersions?, _ ask: Int) -> Bool {
        guard place.answered(ask, now) else { return false }
        guard let now else { return true }
        (shown, failure) = (now.item, nil)
        // The one that is previewed is read again where its record is another, and where it isn't there any more it closes and it is said why.
        if let open = previewing, !now.versions.contains(where: { $0.id == open.id }) {
            previewing = nil
            store.notify(now.missing)
        }
        return true
    }

    /* The version on screen, by its id: which record that is, and beside which row, is `place`'s to say. */
    private struct Preview: Identifiable {
        /* As it was picked: what is still drawn of it while it closes, and the version the person saw it beside as the present one (what Restore may take the place of). */
        let first: VersionListView
        var id: String { first.id }

        func picked(_ version: VersionListView) -> VersionListView {
            var version = version
            version.shownOver = first.shownOver
            return version
        }
    }

    /* The file's row and the record a copy is read by, whole: what somebody shared has no count of its changes. */
    private struct Record: Hashable {
        let node: NodeView
        let copy: String
    }

    private func load() async {
        place = now
        let ask = place.asked()
        do {
            // Sizes are sealed in each version's envelope, which is opened for its own rather than read off the list.
            let now = try await store.vault.shownVersions(of: item.ref)
            // Whoever asks next is already on its way, and what it reads stands.
            try Task.checkCancellation()
            guard show(now, ask) else { return }
        } catch {
            guard show(nil, ask) else { return }
            if let words = ErrorWords.say(error) { failure = words }
            store.heard(error)
        }
        // The next load is already on its way.
        guard !Task.isCancelled else { return }
        loaded = true
        // A family folder's versions are judged by the family's member list, as its rows are.
        await store.judgeFamilyVersions(versions, of: place.shown?.item ?? shown)
        if !Task.isCancelled { judged = true }
    }
}

/* MARK: Info */

/* Plain facts in the same order on every client, then who can open and tags, each a way in. */
struct InfoSheet: View {
    @Environment(DriveStore.self) private var store
    @Environment(\.dismiss) private var dismissSheet
    let item: Opened
    /* Set when Info sits beside the list (an inspector), which `dismiss` would not close. */
    var close: (() -> Void)? = nil
    var open: (NodeAction) -> Void = { _ in }
    /* Check it's Maya from the Added by line, in Info's place. */
    @State private var step: ContactStep?
    /* The same for a family's member: the family's check, as its page opens it. */
    @State private var familyCheck: DriveStore.FamilyMemberCheck?
    /* Its photo's details, over Info. Beside the list, Info follows the selection: another item or version starts without them. */
    @State private var photo = false
    /* Who can open a family item (docs/family-sharing-design.md 5), as the server lists its grants and its folders'. */
    @State private var familyWho: FamilyWhoCanOpen.Answer?
    @State private var familyTries = 0

    private func dismiss() {
        if let close { close() } else { dismissSheet() }
    }

    var body: some View {
        NavigationStack {
            List {
                Section {} header: {
                    VStack(spacing: Alpine.Space.s2) {
                        FileMark(item: item, box: store.thumbnailData(for: item) != nil ? 120 : 88)
                        Text(item.name).font(.title3.weight(.bold)).foregroundStyle(Alpine.ink).multilineTextAlignment(.center)
                    }
                    .frame(maxWidth: .infinity)
                    .textCase(nil)
                    .listRowInsets(EdgeInsets(top: Alpine.Space.s2, leading: 0, bottom: 0, trailing: 0))
                }
                if let provenance = store.provenance(of: item) {
                    Section {
                        UnverifiedMark(provenance: provenance, row: true).alpineRow()
                    } footer: {
                        Text(provenance.explanation).foregroundStyle(Alpine.inkMuted)
                    }
                } else if item.sentBy == nil, let saved = store.savedCopy(of: item) {
                    // Kept on purpose from a link: said plainly, without a mark or a warning's colour.
                    Section {
                        Text(saved.line).font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted).padding(.vertical, Alpine.Space.s2).alpineRow()
                    }
                }
                if let restored = store.restoredLine(for: item) {
                    Section {
                        Text(restored).font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted).padding(.vertical, Alpine.Space.s2).alpineRow()
                    }
                }
                Section {
                    fact("Kind", kind)
                    if let size = item.size { fact("Size", formatBytes(Int64(size))) }
                    if item.isFolder, let count = store.folders[item.id].map({ $0.count + (store.unreadable[item.id]?.count ?? 0) }) { fact("Size", count == 1 ? "1 item" : "\(count) items") }
                    // Said as the rows and the web's details say it: "Today, 11:17 AM", "Yesterday", "6 Oct".
                    if let changed = changedLabel(item.modified) { fact("Changed", changed) }
                    let added = changedLabel(parseDate(item.node.createdAt))
                    if let added { fact("Added", added) }
                    // What Recent goes by (a rename, a move), said only when neither date above is it.
                    if let when = changedLabel(item.recentAt ?? item.changed), when != changedLabel(item.modified), when != added { fact("Changed in HushOS", when) }
                    // Written by someone this person's devices first saw and nobody checked (6.4): no mark, and the way to check.
                    if let sent = item.sentBy, !sent.made { sentence("Added by", value: sent.words, chevron: false).alpineRow() }
                    if let seen = store.seenBy(of: item) { addedBy(seen) }
                    if let maker = store.maker(of: item) { sentence("Added by", value: maker, chevron: false).alpineRow() }
                    if let sent = item.sentBy, sent.made { sentence("From", value: sent.words, chevron: false).alpineRow() }
                    // A family folder's item: who wrote it and who vouched, as the web's Info says (details-panel.tsx).
                    if let verdict = store.familyVerdict(of: item) {
                        if verdict.mark != nil, let changed = verdict.changedBy { sentence(changed.label, value: changed.words, chevron: false).alpineRow() }
                        if let written = verdict.writtenBy { sentence("Written by", value: written, chevron: false).alpineRow() }
                        ForEach(verdict.replacedBy, id: \.self) { line in
                            Text(line).foregroundStyle(Alpine.inkMuted).alpineRow()
                        }
                        if let verified = verdict.verifiedBy { sentence("Checked", value: verified, chevron: false).alpineRow() }
                    }
                    if let folder = folderName, let parent = item.node.parentId {
                        // Where it is, one tap away: Files opens at that folder.
                        Button {
                            dismiss()
                            store.route = parent == store.rootId ? .files(folder: nil, preview: nil) : .node(id: parent)
                        } label: { link("Folder", value: Text(folder).foregroundStyle(Alpine.inkMuted)) }
                        .alpineRow()
                        .accessibilityHint("Opens “\(folder)” in Files")
                    }
                }
                Section {
                    let can = store.capabilities(of: item)
                    if can.share {
                        Button { dismiss(); open(.share(item)) } label: { sentence("Who can open", value: whoCanOpen, chevron: true) }
                            .alpineRow()
                    } else if store.owner(of: item) != .unknown {
                        sentence("Who can open", value: whoCanOpen, chevron: false).alpineRow()
                    }
                    if familyWho == .incomplete {
                        Button("Try again") { familyWho = nil; familyTries += 1 }.foregroundStyle(Alpine.primary).alpineRow()
                    }
                    if item.isFolder, store.isFamily(item), !can.share { ManageAddLinksRow(folder: item) }
                    let tags = store.tagRegistry(of: item).tags(of: item.id)
                    if can.tags {
                        Button { dismiss(); open(.tags(item)) } label: {
                            link("Tags", value: Text(tags.isEmpty ? "None" : tags.map(\.name).joined(separator: ", ")).foregroundStyle(Alpine.inkMuted))
                        }
                        .alpineRow()
                    } else if store.tagWorkspace(of: item) != nil, !tags.isEmpty {
                        // A family folder this phone may only read: its tags shown, not changed.
                        sentence("Tags", value: tags.map(\.name).joined(separator: ", "), chevron: false).alpineRow()
                    }
                }
                if !item.isFolder, item.node.currentVersion != nil, PhotoDetails.offered(name: item.name, mime: item.metadata.mime) {
                    // Nothing of the file is read before this is opened.
                    Section {
                        Button { photo = true } label: { link(PhotoDetails.title, value: Text(verbatim: "")) }.alpineRow()
                    }
                }
            }
            .listStyle(.insetGrouped)
            .alpineGrouped()
            .navigationTitle("Info")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
            .navigationDestination(isPresented: $photo) { PhotoDetailsView(item: item).environment(store) }
            .onChange(of: "\(item.node.workspaceId)/\(item.id)/\(item.node.currentVersion?.id ?? "")") { _, _ in photo = false }
            .contactSteps($step, store: store) { Task { await store.refreshSigners() } }
            .sheet(item: $familyCheck) { check in
                MemberCheckSheet(check: check.check, summary: check.summary, me: check.me, organizer: check.organizer,
                                 checked: { _ in Task { await store.refreshSigners(); await store.rejudgeFamilies(check.summary.id) } },
                                 done: { familyCheck = nil })
                    .environment(store)
            }
            // A mark's check started here stays up when the mark goes: Info hosts it, not the mark.
            .contactHost(.info, store: store)
            .task(id: store.thumbnailAsk(item)) { store.thumbnail(for: item) }
            .onDisappear { store.sawRestored(item) }
            .task(id: "who-\(item.id)-\(familyTries)-\(store.sessionKey.hashValue)") { familyWho = await store.familyWhoCanOpen(item) }
        }
    }

    private var kind: String {
        if item.isFolder { return "Folder" }
        let type = NodeRow.type(for: item)
        let ext = (item.name as NSString).pathExtension.uppercased()
        // The system has no name for unknown types ("data"); say what the name says instead.
        if type == .data || type.localizedDescription == nil { return ext.isEmpty ? "File" : "\(ext) file" }
        return type.localizedDescription ?? "File"
    }

    private var folderName: String? {
        guard let parent = item.node.parentId else { return nil }
        if parent == store.rootId { return "Files" }
        return store.known(parent)?.name ?? store.names[parent]
    }

    private var whoCanOpen: String {
        // A family item is the family's: everyone in it, then each person and link outside it, shown to every member;
        // incomplete when any of it couldn't be loaded, never the family alone.
        if store.isFamily(item) {
            switch familyWho {
            case .lines(let lines)?: return lines.joined(separator: "\n")
            case .incomplete?: return FamilyWhoCanOpen.incomplete
            case nil: return ""
            }
        }
        guard store.isOwn(item) else {
            let mount = store.mounts.first { $0.share.workspaceId == item.node.workspaceId }
            return mount.map { "Shared by \($0.share.granter.name.isEmpty ? $0.share.granter.email : $0.share.granter.name)" } ?? "Shared with you"
        }
        // Everyone it opens to, you first: its own people and links, or the folder's it sits in.
        if let who = store.whoCanOpenWithYou(item.id) { return who }
        if let parent = item.node.parentId, let shared = store.sharedAncestor(from: parent), let who = store.whoCanOpenWithYou(shared) { return who }
        return "Only you"
    }

    /*
     * A value that is a sentence ("You, Sam and anyone with the link"): beside its label when
     * short, on its own line under it when long, always whole. No link icon here; that is for
     * list rows, where space is short.
     */
    @ViewBuilder private func sentence(_ label: String, value: String, chevron: Bool) -> some View {
        let chevronMark = Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(Alpine.inkMuted)
        if value.count <= 18 {
            HStack {
                Text(label).foregroundStyle(Alpine.ink)
                Spacer()
                Text(value).foregroundStyle(Alpine.inkMuted)
                if chevron { chevronMark }
            }
            .contentShape(Rectangle())
        } else {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text(label).foregroundStyle(Alpine.ink)
                    Text(value).foregroundStyle(Alpine.inkMuted).fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 0)
                if chevron { chevronMark }
            }
            .padding(.vertical, Alpine.Space.s1)
            .contentShape(Rectangle())
        }
    }

    private func addedBy(_ seen: SeenWriter) -> some View {
        // A family's member is checked as the family's page checks them; anyone else by their own words.
        let family = seen.groupId.flatMap { store.memberCheck(groupId: $0, userId: seen.id) }
        let pin = store.pins[seen.id.lowercased()]
        let email = seen.email ?? pin?.email
        return HStack(alignment: .firstTextBaseline) {
            Text(item.writerAdded ? "Added by" : "Changed by").foregroundStyle(Alpine.ink)
            Spacer()
            VStack(alignment: .trailing, spacing: 2) {
                Text(seen.shown).foregroundStyle(Alpine.inkMuted).multilineTextAlignment(.trailing)
                HStack(spacing: 4) {
                    Text(SeenWriter.notVerified)
                    if family != nil || email?.isEmpty == false {
                        Text("·")
                        Button("Check it’s \(firstName(seen.name))") {
                            if let family { familyCheck = family } else if let email { step = .check(email: email, name: pin?.name ?? seen.name) }
                        }
                        .fontWeight(.semibold).buttonStyle(.borderless)
                    }
                }
                .font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted)
            }
        }
        .padding(.vertical, Alpine.Space.s1)
        .alpineRow()
    }

    private func fact(_ label: String, _ value: String) -> some View {
        HStack {
            Text(label).foregroundStyle(Alpine.ink)
            Spacer()
            Text(value).foregroundStyle(Alpine.inkMuted).multilineTextAlignment(.trailing)
        }
        .alpineRow()
    }

    private func link(_ label: String, value: Text) -> some View {
        HStack {
            Text(label).foregroundStyle(Alpine.ink)
            Spacer()
            value.lineLimit(1)
            Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(Alpine.inkMuted)
        }
        .contentShape(Rectangle())
    }
}

/* MARK: An item's tags */

/*
 * Tick tags on and off, or type to find or add one. Removing a tag from the whole
 * list happens only in Manage tags, which asks first.
 */
struct ItemTagsSheet: View {
    @Environment(DriveStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let item: Opened
    @State private var selected: Set<String> = []
    /* What the item carried when the list was read: Done saves only the change from it, and waits for it. */
    @State private var read: Set<String>?
    @State private var query = ""
    @State private var loaded = false
    @State private var managing = false

    /* The list the item's tags are in: its family folder's, shared with the family, or My files'. */
    private var workspace: String? { store.tagWorkspace(of: item) }
    private var registry: TagRegistry { store.registry(in: workspace) }

    /* The Tags page's words for a list that couldn't be read. */
    private var unread: String {
        guard let workspace, let place = store.tagPlaces.first(where: { $0.workspace?.lowercased() == workspace }) else { return "Your tags couldn’t be opened" }
        return "The tags in \(place.title) couldn’t be opened"
    }

    private var shown: [Tag] {
        let needle = query.trimmingCharacters(in: .whitespaces)
        return registry.tags.filter { needle.isEmpty || $0.name.localizedCaseInsensitiveContains(needle) }
    }

    var body: some View {
        NavigationStack {
            List {
                Section {} header: {
                    HStack(spacing: Alpine.Space.s2) {
                        HStack(spacing: Alpine.Space.s2) {
                            Image(systemName: "magnifyingglass").foregroundStyle(Alpine.inkMuted)
                            TextField("Find or add a tag", text: $query).submitLabel(.done).onSubmit(create).foregroundStyle(Alpine.ink)
                        }
                        .padding(.horizontal, 14).frame(height: Theme.control)
                        .background(Alpine.surface, in: Capsule())
                        .highContrastEdge(Capsule())
                        Button("Add", action: create).buttonStyle(PrimaryCapsuleStyle())
                            .disabled(read == nil || query.trimmingCharacters(in: .whitespaces).isEmpty)
                    }
                    .textCase(nil)
                    .listRowInsets(EdgeInsets(top: Alpine.Space.s2, leading: 0, bottom: Alpine.Space.s2, trailing: 0))
                }
                Section {
                    if loaded && shown.isEmpty {
                        if read == nil || query.trimmingCharacters(in: .whitespaces).isEmpty {
                            Text(store.tagsRead(in: workspace) ? "No tags yet" : unread).foregroundStyle(Alpine.inkMuted).alpineRow()
                        } else {
                            Button { create() } label: {
                                Label("Add “\(query.trimmingCharacters(in: .whitespaces))”", systemImage: "plus").foregroundStyle(Alpine.primary)
                            }
                            .alpineRow()
                        }
                    }
                    ForEach(shown) { tag in
                        // Before the list is read: what this phone kept, to look at.
                        let on = read == nil ? registry.tags(of: item.id).contains { $0.id == tag.id } : selected.contains(tag.id)
                        Button {
                            guard read != nil else { return }
                            if on { selected.remove(tag.id) } else { selected.insert(tag.id) }
                        } label: {
                            HStack(spacing: Alpine.Space.s3) {
                                TagDot(tag: tag, size: 14)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(tag.name).font(.body.weight(on ? .semibold : .regular)).foregroundStyle(Alpine.ink)
                                    let count = registry.nodes(with: tag.id).count
                                    Text(count == 1 ? "1 item" : "\(count) items").font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted)
                                }
                                Spacer()
                                SelectCheck(on: on)
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(on ? .isSelected : [])
                        .alpineRow()
                    }
                } footer: {
                    if workspace == nil { Text("Only you see your tags.").font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted) }
                }
                Section {
                    Button { managing = true } label: {
                        HStack { Text("Manage tags").foregroundStyle(Alpine.primary); Spacer(); Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(Alpine.inkMuted) }
                    }
                    .alpineRow()
                }
            }
            .listStyle(.insetGrouped)
            .alpineGrouped()
            .navigationTitle("Tags")
            .navigationSubtitle(Text(item.name))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") {
                        guard let before = read else { return }
                        let chosen = selected
                        let nodeId = item.id
                        dismiss()
                        let workspace = workspace
                        // Only what was turned on or off here, onto the list as the save reads it: another member's tag stays.
                        Task { await store.changeTag(in: workspace) { registry in try registry.applyChoice(to: nodeId, read: before, chosen: chosen) } }
                    }
                    .disabled(read == nil)
                }
            }
            .sheet(isPresented: $managing) {
                NavigationStack {
                    TagsView(browse: false).toolbar { ToolbarItem(placement: .cancellationAction) { Button("Done") { managing = false } } }
                }
                .environment(store)
            }
        }
        // Again when Manage tags closes, if nothing was read yet: Try again there may have brought the list.
        .task(id: managing) {
            guard !managing, read == nil else { return }
            guard await store.refreshTags(in: workspace) else {
                if !Task.isCancelled { loaded = true }
                return
            }
            let carried = Set(registry.tags(of: item.id).map(\.id))
            read = carried
            selected = carried
            loaded = true
        }
    }

    private func create() {
        let name = query.trimmingCharacters(in: .whitespaces)
        guard read != nil, !name.isEmpty else { return }
        query = ""
        if let existing = registry.tags.first(where: { $0.name.caseInsensitiveCompare(name) == .orderedSame }) {
            selected.insert(existing.id)
            return
        }
        Task {
            await store.changeTag(in: workspace) { registry in _ = try registry.add(name: name) }
            if let created = registry.tags.first(where: { $0.name.caseInsensitiveCompare(name) == .orderedSame }) { selected.insert(created.id) }
        }
    }
}
