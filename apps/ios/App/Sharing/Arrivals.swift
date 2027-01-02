import HushOSKit
import SwiftUI
import UIKit

/*
 * What came through this person's links that let people add files (docs/editable-links-design.md 3), on screen: how many are
 * being added to a folder, what couldn't be and what to do with it, what a deletion would take of it, and the question before
 * a file that can run leaves HushOS. The rounds are the kit's (TakingIn), one a minute while the app is in front.
 */

extension DriveStore {
    /* One look, by itself or as the person asked. Its failure is only the person's to hear when they did. */
    private func takeIn(asked: Bool) async throws {
        // Only while the app is in front; leaving it ends a round that runs (MainView).
        guard UIApplication.shared.applicationState != .background, let session = beginSession() else { return }
        let vault = vault
        try await takingIn.round(vault, asked: asked, current: { [weak self] in self?.current(session) == true }) { [weak self] folder in
            guard let self, current(session) else { return }
            await refresh(folder: folder.nodeId, session: session)
        }
    }

    /* Beside the live sync: skipped while the last look still runs, and until this phone's copy of the drive is whole (the kit asks). */
    func lookForArrivals() {
        guard !offline else { return }
        Task { try? await takeIn(asked: false) }
    }

    /* What the person said of files that were set aside, and another go at once. */
    func addAside(_ files: [AsideFile], to folder: FolderAt? = nil) async throws {
        if let folder { takingIn.choose(files, folder) } else { takingIn.agree(files) }
        try await takeIn(asked: true)
    }

    func deleteAside(_ files: [AsideFile]) async throws {
        guard let session = beginSession() else { return }
        try await takingIn.delete(files, vault, current: { [weak self] in self?.current(session) == true })
        await loadAccount()
    }

    /* The top folder of one of this account's drives, or of a family's folder it may change: where another folder is chosen from. */
    func topFolder(of workspaceId: String) -> String? {
        let id = workspaceId.lowercased()
        if id == myWorkspace?.lowercased() { return rootId }
        return familyWritableArea(workspace: id)?.root?.id
    }
}

// MARK: In a folder and on Home

/* "Adding 3 files", and what couldn't be added. On Home, `folderId` nil: what couldn't be, of every folder. */
struct ArrivalsLine: View {
    @Environment(DriveStore.self) private var store
    let folderId: String?
    @State private var reviewing = false

    static func shown(_ store: DriveStore, in folderId: String?) -> Bool {
        guard let folderId else { return !store.takingIn.aside.isEmpty }
        return store.takingIn.adding(in: folderId) > 0 || !store.takingIn.aside(in: folderId).isEmpty
    }

    var body: some View {
        let adding = folderId.map(store.takingIn.adding(in:)) ?? 0
        let aside = folderId.map(store.takingIn.aside(in:)) ?? store.takingIn.aside
        VStack(alignment: .leading, spacing: Alpine.Space.s2) {
            if adding > 0 {
                HStack(spacing: Alpine.Space.s2) {
                    ProgressView().controlSize(.small)
                    Text("Adding \(AddLinkWords.files(adding))").font(Theme.Text.footnote).monospacedDigit().foregroundStyle(Alpine.inkMuted)
                }
                .padding(.horizontal, Alpine.Space.s1)
                .accessibilityElement(children: .combine)
            }
            if !aside.isEmpty {
                let asks = aside.allSatisfy { !$0.by.isEmpty }
                HStack(spacing: Alpine.Space.s3) {
                    Text(asks ? "\(AddLinkWords.files(aside.count)) came through a link" : "\(AddLinkWords.files(aside.count)) couldn’t be added")
                        .font(Theme.Text.callout).foregroundStyle(Alpine.ink)
                    Spacer(minLength: 0)
                    Button("Review") { reviewing = true }.font(Theme.Text.callout.weight(.semibold)).foregroundStyle(Alpine.primary).buttonStyle(.borderless)
                }
                .padding(.horizontal, Alpine.Space.s4).padding(.vertical, Alpine.Space.s3)
                .background(Alpine.surface, in: RoundedRectangle(cornerRadius: Alpine.Radius.card))
            }
        }
        .textCase(nil)
        .sheet(isPresented: $reviewing) { AsideSheet(folderId: folderId).environment(store) }
    }
}

private struct AsideSheet: View {
    @Environment(DriveStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let folderId: String?

    var body: some View {
        let aside = folderId.map(store.takingIn.aside(in:)) ?? store.takingIn.aside
        NavigationStack {
            List {
                ForEach(AsideFile.groups(aside)) { AsideGroupSection(group: $0) }
            }
            .listStyle(.insetGrouped)
            .alpineGrouped()
            .navigationTitle("Sent through a link")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        // Nothing left to review. Asked here: the line this was opened from is gone by then.
        .onChange(of: aside.isEmpty) { _, none in if none { dismiss() } }
    }
}

/* Who sent a file through a link, on one line: a long name is cut, never the words that say nobody checked it. */
struct SentLine: View {
    let sent: SentBy

    var body: some View {
        if let name = sent.name {
            HStack(spacing: 0) {
                Text(sent.made ? "From \(name)" : name).lineLimit(1)
                Text(SentBy.byLink).lineLimit(1).fixedSize().layoutPriority(1)
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(sent.line)
        } else { Text(sent.line) }
    }
}

/* One folder's, for one reason. What it asks is of the very files it named: others here now, and the question is gone. */
private struct AsideGroupSection: View {
    @Environment(DriveStore.self) private var store
    let group: AsideFile.Group
    @State private var busy = false
    @State private var deleting: [AsideFile]?
    @State private var placing: Placing?
    @State private var error = ""

    private struct Placing: Identifiable {
        let files: [AsideFile]
        let top: String
        var id: String { top }
    }

    private var first: AsideFile { group.first }
    private var one: Bool { group.files.count == 1 }
    private var family: String? {
        store.familyAreaGroups[first.at.workspaceId].flatMap { id in store.familyList?.first { $0.id == id }?.name }
    }

    private var reason: String {
        switch first.why {
        case .damaged: return one ? "It’s damaged." : "They’re damaged."
        case .unopened: return "This device can’t open \(one ? "it" : "them")."
        case .later: return "Update HushOS to add \(one ? "this file" : "these files")."
        case .folder: return "This folder can’t take \(one ? "it" : "them")."
        case .seen(let by):
            // A contact by the name this person keeps, anyone else by address.
            let people = by.filter { $0.who.hasPrefix("person:") }.map { opener in
                store.pins[String(opener.who.dropFirst("person:".count)).lowercased()]?.name ?? opener.email
            }
            return AddLinkWords.seen(people, linked: by.contains { $0.who.hasPrefix("link:") }, files: group.files.count)
        }
    }

    private var place: String {
        if first.at.folderId == store.rootId?.lowercased() { return "Files" }
        if let known = store.known(first.at.folderId, in: first.at.workspaceId)?.name { return known }
        return store.familyRoot(first.at.folderId)?.name ?? "A folder"
    }

    var body: some View {
        let seen = !first.by.isEmpty
        let top = store.topFolder(of: first.at.workspaceId)
        Section {
            ForEach(group.files) { one in
                HStack(spacing: Alpine.Space.s3) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(one.file.said?.details.name ?? TakingIn.nameless).font(Theme.Text.body).foregroundStyle(Alpine.ink).lineLimit(1)
                        if let said = one.file.said {
                            SentLine(sent: SentBy(typed: said.details.from)).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted)
                        }
                    }
                    Spacer(minLength: 0)
                    if let size = one.file.said?.size { Text(formatBytes(Int64(clamping: size))).font(Theme.Text.footnote).monospacedDigit().foregroundStyle(Alpine.inkMuted) }
                }
                .padding(.vertical, Alpine.Space.s1).alpineRow()
            }
            if !error.isEmpty { Text(error).foregroundStyle(Alpine.danger).alpineRow() }
            // Not to be changed from here now, or nothing to do from this phone: only said.
            if first.why != .unopened, top != nil {
                if busy { Underway(deleting == nil ? "Adding" : "Deleting").alpineRow() } else {
                    if seen {
                        Button("Add here") { [files = group.files] in run("Couldn’t add the files.") { try await store.addAside(files) } }.foregroundStyle(Alpine.primary).alpineRow()
                    }
                    if seen || first.why == .folder, let top {
                        Button("Choose another folder") { placing = Placing(files: group.files, top: top) }.foregroundStyle(Alpine.primary).alpineRow()
                    }
                    Button("Delete", role: .destructive) { deleting = group.files }.foregroundStyle(Alpine.danger).alpineRow()
                }
            }
        } header: {
            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .firstTextBaseline, spacing: Alpine.Space.s2) {
                    Text(place).font(Theme.Text.headline).foregroundStyle(Alpine.ink).lineLimit(1)
                    if let family { Text(family).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted).lineLimit(1) }
                }
                Text(reason).font(Theme.Text.callout).foregroundStyle(Alpine.ink).fixedSize(horizontal: false, vertical: true)
            }
            .textCase(nil)
            // On one view of the section: on the section itself every row would present its own, and close the other.
            .onChange(of: Set(group.files.map(\.id))) { (deleting, placing) = (nil, nil) }
            .alert(deleting.map { "Delete \(AddLinkWords.files($0.count)) forever?" } ?? "", isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
                   presenting: deleting) { files in
                Button("Cancel", role: .cancel) {}
                Button("Delete forever", role: .destructive) { run("Couldn’t delete the files.") { try await store.deleteAside(files) } }
            } message: { _ in Text("This can’t be undone.") }
            .sheet(item: $placing) { placing in
                PlacePicker(title: "Add \(AddLinkWords.files(placing.files.count))", workspaceId: first.at.workspaceId, top: placing.top, from: first.at.folderId) { folder in
                    run("Couldn’t add the files.") { try await store.addAside(placing.files, to: FolderAt(workspaceId: first.at.workspaceId, folderId: folder)) }
                }
                .environment(store)
            }
        }
    }

    private func run(_ failed: String, _ work: @escaping () async throws -> Void) {
        busy = true
        error = ""
        Task {
            do { try await work() } catch {
                if let words = ErrorWords.say(error, otherwise: "Try again.") { self.error = "\(failed) \(words)" }
            }
            busy = false
        }
    }
}

/* One folder of one drive, from its top down. */
private struct PlacePicker: View {
    @Environment(DriveStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let title: String
    let workspaceId: String
    let top: String
    /* The folder they were for: nothing is asked to go there again. */
    let from: String
    let pick: (String) -> Void
    @State private var trail: [Opened] = []

    private var at: String { trail.last?.id ?? top }
    private var name: String { trail.last?.name ?? store.familyRoot(top)?.name ?? "Files" }

    var body: some View {
        let listed = store.folders[at]
        NavigationStack {
            List {
                if let listed {
                    let folders = listed.filter(\.isFolder).sorted(by: Opened.byName)
                    if folders.isEmpty { Text("No folders in here.").font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted).alpineRow() }
                    ForEach(folders) { folder in
                        Button { trail.append(folder) } label: {
                            HStack(spacing: Alpine.Space.s3) {
                                FolderGlyph(folder: folder).frame(width: Theme.mark * 0.9, height: Theme.mark * 0.9 * 46 / 56).frame(width: Theme.mark, height: Theme.mark)
                                Text(folder.name).font(Theme.Text.body).foregroundStyle(Alpine.ink).lineLimit(1)
                                Spacer(minLength: 0)
                                Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(Alpine.inkMuted)
                            }
                            .frame(minHeight: Theme.row).contentShape(Rectangle())
                        }
                        .buttonStyle(.plain).itemRow()
                    }
                } else if store.folderProblems[at] != nil {
                    Text("This folder isn’t available.").font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted).alpineRow()
                } else {
                    ProgressView().frame(maxWidth: .infinity).alpineRow()
                }
            }
            .listStyle(.insetGrouped)
            .alpineGrouped()
            .navigationTitle(title)
            .navigationSubtitle(Text(name))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    if trail.isEmpty { Button("Cancel") { dismiss() } } else {
                        Button { trail.removeLast() } label: { Image(systemName: "chevron.left") }.accessibilityLabel("Up one folder")
                    }
                }
            }
            .safeAreaInset(edge: .bottom) {
                let here = at.lowercased() == from
                Button {
                    dismiss()
                    pick(at)
                } label: { Text(here ? "Already here" : "Add here").frame(maxWidth: .infinity) }
                    .buttonStyle(PrimaryCapsuleStyle())
                    .disabled(here || listed == nil || !store.capabilities(ofFolder: at).upload)
                    .padding(.horizontal, Alpine.Space.s4).padding(.vertical, Alpine.Space.s3)
                    .background(Alpine.ground)
            }
            .task(id: at) { if store.folders[at] == nil { await store.refresh(folder: at) } }
        }
    }
}

// MARK: What a deletion takes with it

/* Files sent through this person's links and not added yet, that go with a folder: asked each time, before the question. */
enum WaitingLoss: Equatable {
    case known(Int), failed

    /* The whole of My files' Trash, as `words` names its links. */
    static let trashLinks = "links to what’s in the Trash"

    /* Beside what else the question says. `through`: "its link". */
    func words(_ through: String) -> String? {
        switch self {
        case .known(let files): AddLinkWords.lost(files, through: through)
        case .failed: "Couldn’t check for files sent through \(through)."
        }
    }
}

extension DriveStore {
    func waitingLoss(_ goes: (WaitingCount) -> Bool) async -> WaitingLoss {
        do { return .known(try await vault.waitingCounts().filter(goes).reduce(0) { $0 + $1.files }) } catch { return .failed }
    }

    /* Of these rows of the Trash; nil for the whole of one's own, which the server empties with what the list doesn't show. */
    func waitingLoss(trash rows: [TrashRow]?) async -> WaitingLoss {
        guard let rows else {
            // Of the vault: `myWorkspace` is known only once My files were opened, and an unlock can come back to Settings.
            guard let mine = try? await vault.displayWorkspaceId().lowercased() else { return .failed }
            return await waitingLoss { $0.workspaceId == mine && !$0.trashed.isEmpty }
        }
        let folders = Set(rows.filter(\.item.isFolder).map { $0.id.lowercased() })
        return folders.isEmpty ? .known(0) : await waitingLoss { !folders.isDisjoint(with: $0.trashed) }
    }

    /* With an item that doesn't open here: it is still in its folder, so by the way down to each link's. */
    func waitingLoss(with item: UnreadableItem) async -> WaitingLoss {
        item.isFolder ? await waitingLoss { $0.isIn(item.id) } : .known(0)
    }

    /* In a family's folders, by the family's own list of them: one may not be open on this phone. */
    func waitingLoss(family groupId: String) async -> WaitingLoss {
        do {
            let waiting = try await vault.waitingCounts()
            guard !waiting.isEmpty else { return .known(0) }
            guard let folders = try await inFamily(nil, { try await $0.folderWorkspaces(of: groupId) }) else { return .failed }
            return .known(waiting.filter { folders.contains($0.workspaceId) }.reduce(0) { $0 + $1.files })
        } catch { return .failed }
    }
}

extension DriveStore {
    /* Delete family folder pressed: asked once what it would take with it is known. */
    func askDeleteFolder(_ ask: DeleteFolderAsk) {
        guard let session = beginSession() else { return }
        Task {
            var ask = ask
            let folder = ask.workspaceId.lowercased()
            ask.loss = await waitingLoss { $0.workspaceId == folder }
            if current(session), manages(ask.groupId) { deletingFolder = ask }
        }
    }
}

/* In a sheet that stays open: said once known, with another try. */
struct WaitingLossLine: View {
    let loss: WaitingLoss?
    let through: String
    let again: () -> Void

    var body: some View {
        if let words = loss?.words(through) {
            VStack(alignment: .leading, spacing: Alpine.Space.s1) {
                Text(words).font(Theme.Text.callout).foregroundStyle(loss == .failed ? Alpine.danger : Alpine.ink)
                if loss == .failed { Button("Try again", action: again).font(Theme.Text.callout.weight(.semibold)).foregroundStyle(Alpine.primary).buttonStyle(.borderless) }
            }
        }
    }
}

// MARK: A file that can run

/* How a file leaves HushOS. */
enum WayOut {
    case open, send, download

    func title(_ name: String) -> String {
        switch self {
        case .open: "Open “\(name)” in another app?"
        case .send: "Send a copy of “\(name)”?"
        case .download: "Download “\(name)”?"
        }
    }

    var action: String {
        switch self {
        case .open: "Open"
        case .send: "Send a copy"
        case .download: "Download"
        }
    }
}

extension DriveStore {
    /*
     * The one way out of HushOS for a file: `go` hands it to another app, or saves it, once the person said yes where it came
     * through a link and can run on a computer. `file` is what goes, so a row fetched as something else than was tapped, or a
     * kept copy, is asked about as what it is. `session`: the one it was asked for in, which may have ended while the file came
     * down: then nothing is asked and nothing goes.
     */
    func handOver(_ file: Leaving, _ way: WayOut, in session: Session?, go: @escaping @MainActor () -> Void) {
        guard let session, stands(session) else { return }
        guard runAgreed.asks(file) else { return go() }
        let question = UIAlertController(title: way.title(file.name), message: RunAgreed.words(file), preferredStyle: .alert)
        question.addAction(UIAlertAction(title: "Cancel", style: .cancel))
        question.addAction(UIAlertAction(title: way.action, style: .default) { [weak self] _ in
            // Asked under one session, answered under none or another: nothing goes.
            guard let self, self.stands(session) else { return }
            self.runAgreed.agree(file)
            go()
        })
        TextPrompt.topController()?.present(question, animated: true)
    }

    /* `session` goes on and the app lock isn't up: what was waited for may still be shown, or handed to another app. */
    func stands(_ session: Session) -> Bool { current(session) && !LockWindow.covers }

    /* A copy to the system's share sheet. */
    func sendCopy(_ copy: CopyUse, as file: Leaving, in session: Session?) {
        handOver(file, .send, in: session) { HandedCopy.present(copy) }
    }
}

/*
 * A readable copy as another app is given it: marked as handed over from here on, never while anything is still asked or waited for.
 * It stays until the system says that is over, and longer where the other app may read it after that.
 */
@MainActor
enum HandedCopy {
    static func present(_ copy: CopyUse) {
        let sheet = sheet(copy)
        // Asked once it is marked: a family let go of meanwhile, or a lock, took its copy with it, and nothing is handed on.
        guard copy.stands else { return }
        TextPrompt.topController()?.present(sheet, animated: true)
    }

    static func sheet(_ copy: CopyUse, done: @escaping () -> Void = {}) -> UIActivityViewController {
        let (file, handed) = (copy.file, copy.handed())
        let sheet = UIActivityViewController(activityItems: [file], applicationActivities: nil)
        // Its own end, or its going without one (the app lock closes it), lets go of the copy with it.
        sheet.completionWithItemsHandler = { activity, completed, _, _ in
            if CopyUse.readsLater(file, activity?.rawValue, completed: completed) { handed?.given() }
            handed?.letGo()
            done()
        }
        return sheet
    }
}
