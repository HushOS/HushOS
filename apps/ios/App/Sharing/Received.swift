import HushOSKit
import QuickLook
import SwiftUI
import UIKit

/*
 * Shared (DESIGN.md): With me is what others gave this account,
 * each row "From Sam · can edit", with Save a copy and Report on a long-press; a share
 * that won't open says to ask that person again. By me is what this account gave, one
 * row an item, saying everyone who can open it; stopping any of it asks once. A HushOS
 * link someone sent opens from the menu at the top.
 */
struct SharedView: View {
    @Environment(DriveStore.self) private var store
    @Environment(AppModel.self) private var model
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var byMe = false
    @State private var mine: [SharedByMe] = []
    /* Those of their links that let people add files, where the server has them. */
    @State private var adding: [MyAddLinkEntry] = []
    @State private var mineLoaded = false
    @State private var mineError: String?
    @State private var pasting = false
    /* What is open over the list: folders, a link, the folders in it. The link is on it too: pushed beside it, it would lie over its own folders. */
    @State private var path = NavigationPath()
    /* The link on `path`, and how much was on it with the link. Set by `open` alone. */
    @State private var link: (page: OpenLink, depth: Int)?
    /* The family of the folder opened from By me; nil for this account's own. */
    @State private var openFamily: String?
    /* Shared has finished appearing: a link may push onto its stack. */
    @State private var onScreen = false
    @State private var showingPeople = false
    /* Review on a row whose granter's account changed (6.7), in a sheet of its own. */
    @State private var step: ContactStep?
    /* The row whose Open is running. */
    @State private var opening: String?
    @State private var action: NodeAction?
    @State private var viewing: Opened?
    /* The same from By me: each side's viewer goes through its own files. */
    @State private var viewingMine: Opened?
    @State private var stopping: Stopping?
    /* What Stop sharing or Turn off link was asked for: one of an item's people, or one of its links. */
    private struct Stopping {
        let item: Opened
        var share: ShareView?
        var link: LinkView?
        var addLink: TitledAddLink?
        /* What tells it from the folder's others just like it. */
        var among: [TitledAddLink] = []
        /* Set with `share`: a link opens it too, and goes on doing so. */
        var linked = false
    }
    /* The Shared tab is the one on screen. */
    private let visible: Bool

    init(visible: Bool = true) { self.visible = visible }

    /* What the load is for, and the session it runs in: a load a new session's adoption dropped starts again. */
    private var loadKey: String { "\(visible ? (byMe ? store.sharingVersion + store.addLinkChanges : -1) : -2)-\(store.sessionKey.hashValue)" }

    private func handle(_ link: AppLink?) {
        guard onScreen else { return }
        switch link {
        case .shared(let mine):
            store.route = nil
            open(nil)
            // The list itself, not the folder left open over it.
            path = NavigationPath()
            byMe = mine
        case .share(let url):
            store.route = nil
            byMe = false
            show(link: url)
        case .incompleteShare:
            store.route = nil
            byMe = false
            // No key to open it with: the browser says the link is incomplete and asks for the whole one.
            show(link: "incomplete")
        default:
            break
        }
    }

    var body: some View {
        let given = Outgoing.items(mine, adding: adding)
        NavigationStack(path: Binding { path } set: { went(to: $0) }) {
            List {
                // The picker over the list's first card, at the list's own first-section margin, the same gap under the
                // title as the other tabs' first card.
                BareSection { header }
                if byMe { sharedByMe(given) } else { sharedWithMe }
            }
            .listStyle(.insetGrouped)
            .alpineGrouped()
            .environment(\.defaultMinListRowHeight, 1)
            .listSectionSpacing(Alpine.Space.s4)
            .navigationTitle("Shared")
            .screenChrome(title: "Shared", root: true) {
                peopleButton
                Menu {
                    Group { Button("Open a link", systemImage: "link") { pasting = true } }.menuItems()
                } label: { HeaderIcon(symbol: "ellipsis") }
                .accessibilityLabel("More")
            }
            .sheet(isPresented: $pasting) { OpenLinkSheet(open: openPasted) }
            .sheet(isPresented: $showingPeople) { PeopleView().environment(store) }
            .contactSheet($step, store: store) { Task { await store.refreshMounts() } }
            .navigationDestination(for: Opened.self) { folder in
                FolderView(folderId: folder.id, title: name(folder), opened: folder).environment(store)
            }
            .navigationDestination(for: OpenLink.self) { link in
                LinkBrowserView(url: link.url, copies: link.copies).environment(store).environment(model)
            }
            // Here, not on a link's page: a folder's page would else take what the one nearest the top hands down.
            .navigationDestination(for: LinkTarget.self) { target in
                LinkBrowserView(url: target.url, copies: target.copies, level: target.level, folder: target.folder, vault: target.vault).environment(store).environment(model)
            }
            .nodeActionSheets(action: $action, store: store)
            .fileViewer($viewing, among: store.mounts.compactMap(\.root), store: store)
            .fileViewer($viewingMine, among: given.compactMap(\.item), store: store)
            .alert(stopTitle, isPresented: Binding(get: { stopping != nil }, set: { if !$0 { stopping = nil } })) {
                Button("Cancel", role: .cancel) { stopping = nil }
                Button(stopping?.share == nil ? "Turn off link" : "Stop sharing", role: .destructive) { stop() }
            } message: {
                Text(stopMessage)
            }
            // A link pushes its page once Shared has finished appearing, as a tap would (Appeared.swift).
            .onFinishedAppearing {
                onScreen = true
                // Back on the list: no folder is open over it.
                store.openFromByMe = nil
                openFamily = nil
            }
            .onChange(of: onScreen) { _, _ in handle(store.route) }
            // Left the family whose folder is open here: back to the list, as Files does.
            .onChange(of: store.leftFamily) { _, left in
                guard let left, left.groupId == openFamily, !path.isEmpty else { return }
                open(nil)
                path = NavigationPath()
            }
            .onChange(of: store.route, initial: true) { _, link in handle(link) }
            .refreshable { await load() }
            // One load at a time, the last one asked: switching sides, and By me again whenever what this
            // account shares changed (a restore, a change from another device, a share stopped), cancel the
            // load before it so an older answer never lands over a newer one. Nothing while the tab is hidden.
            .task(id: loadKey) {
                guard visible else { return }
                await load()
            }
        }
    }

    /* A link from outside replaces one already open: back out of it first, then push the new one. */
    private func show(link: String) {
        guard self.link != nil else { return open(OpenLink(link)) }
        open(nil)
        Task {
            try? await Task.sleep(for: .milliseconds(450))
            open(OpenLink(link))
        }
    }

    /* Whoever takes a link's pages away ends the copies they show. */
    private func open(_ next: OpenLink?) {
        var now = path
        if let link {
            link.page.copies.end(from: 0)
            now.removeLast(max(0, now.count - link.depth + 1))
        }
        if let next { now.append(next) }
        link = next.map { ($0, now.count) }
        path = now
    }

    /* A page was opened, or left by Back, on `path`. */
    private func went(to now: NavigationPath) {
        path = now
        guard let link else { return }
        if now.count < link.depth { open(nil) } else { link.page.copies.end(from: now.count - link.depth + 1) }
    }

    private var peopleButton: some View {
        Button { showingPeople = true } label: {
            Label("Contacts", systemImage: "person.2").labelStyle(.titleAndIcon)
        }
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: Alpine.Space.s3) {
            if store.offline { OfflineCapsule() }
            Picker("Which", selection: $byMe) {
                Text("With me").tag(false)
                Text("By me").tag(true)
            }
            .pickerStyle(.segmented)
        }
    }

    /* A pasted link opens here only if it is this server's; another server's says so plainly. */
    private func openPasted(_ text: String) {
        guard let url = URL(string: text) else { return open(OpenLink(text)) }
        switch AppLinks.parse(url, server: model.origin) {
        case .success(.share(let rebuilt)): open(OpenLink(rebuilt))
        case .failure(.otherServer(let host)): store.notify("That link is for another HushOS server (\(host)).")
        default: open(OpenLink(text))
        }
    }

    /* MARK: With me */

    @ViewBuilder private var sharedWithMe: some View {
        if let failure = store.mountsError, store.mounts.isEmpty {
            EmptyStateView(title: "Couldn’t load what’s shared", message: "Check your connection and try again.") {
                Button("Try again") { Task { await load() } }.buttonStyle(PrimaryCapsuleStyle())
            }
            .bareRow(top: Alpine.Space.s8)
            .accessibilityHint(failure)
        } else if store.mountsLoaded && store.mounts.isEmpty {
            EmptyStateView(title: "Nothing shared with you yet")
                .bareRow(top: Alpine.Space.s8)
        } else if !store.mountsLoaded {
            ProgressView().frame(maxWidth: .infinity).listRowBackground(Color.clear)
        } else {
            Section {
                ForEach(store.mounts) { mount in received(mount) }
            }
        }
    }

    private func granter(_ mount: ShareMount) -> String {
        mount.share.granter.name.isEmpty ? mount.share.granter.email : mount.share.granter.name
    }

    @ViewBuilder private func received(_ mount: ShareMount) -> some View {
        // A family's share says who made it and in which family (the sealer may be a manager after a key change).
        let who = mount.family?.line ?? "From \(granter(mount).split(separator: " ").first.map(String.init) ?? granter(mount))"
        let from = "\(who) · \(mount.share.role == "editor" ? "can edit" : "can view")"
        if let root = mount.root {
            Group {
                if root.isFolder {
                    NavigationLink(value: root) { NodeRow(item: root, note: from, access: false, familyVerified: mount.family?.verified) }
                        .accessibilityHint(opens(root))
                } else {
                    Button { Opener.open(root, store: store) { viewing = $0 } } label: { NodeRow(item: root, note: from, access: false, familyVerified: mount.family?.verified) }
                        .buttonStyle(.plain)
                        .accessibilityHint(opens(root))
                }
            }
            .contextMenu {
                Group {
                    // What the table gives the top of a share, by the role it came with (ListCapabilities, `top`): a viewer's
                    // changes nothing; an editor's is renamed, coloured and has its versions, but is moved, copied or
                    // trashed only inside the shared folder.
                    // From the mount's own role, as checked when it was mounted: known on a cold start, before one's own drive is.
                    let can = ListCapabilities(.shared(editor: mount.share.role == "editor", toolsBeside: false), top: true)
                    if root.isFolder {
                        NavigationLink(value: root) { Label("Open", systemImage: "folder") }
                    } else if can.item.open {
                        Button("Open", systemImage: "eye") { Opener.open(root, store: store) { viewing = $0 } }
                        Button("Send a copy", systemImage: "square.and.arrow.up") { action = .sendCopy(root) }
                    }
                    if root.isFolder && can.item.keepOffline {
                        if Offline.isFolderKept(store.keptID(root)) {
                            Button("Remove from this phone", systemImage: "iphone.slash") {
                                store.removeKeptFolder(store.keptID(root), name: root.name)
                            }
                        } else {
                            Button("Keep on this phone", systemImage: "arrow.down.circle") { Task { await store.keepFolder(root) } }
                        }
                    } else if can.item.keepOffline {
                        KeepItems(item: root, store: store)
                    }
                    if can.item.saveCopy {
                        Button("Save a copy to My files", systemImage: "plus.square.on.square") { Task { await store.saveCopy(root) } }
                    }
                    if can.item.change {
                        Section {
                            Button("Rename", systemImage: "pencil") { Rename.ask(root, store: store) }
                            if root.isFolder { Button("Colour", systemImage: "paintpalette") { action = .colour([root]) } }
                        }
                    }
                    Section {
                        if !root.isFolder && can.item.versions { Button("Versions", systemImage: "clock.arrow.circlepath") { action = .versions(root) } }
                        if can.item.info { Button("Info", systemImage: "info.circle") { action = .info(root) } }
                    }
                    if can.item.report {
                        Divider()
                        Button("Report", systemImage: "flag") { action = .report(root) }
                    }
                }.menuItems()
            }
            .itemRow(item: root)
        } else if let trust = mount.trust {
            // Waiting on the person, said calmly (docs/optional-verification.md 6.4): Open (which adds or follows them),
            // Review (an account that changed), Try again (a check that couldn't run), or nothing they can do yet.
            HStack(spacing: Alpine.Space.s3) {
                Image(systemName: mount.share.node.kind == "folder" ? "folder" : "doc").foregroundStyle(Alpine.inkMuted)
                    .frame(width: Theme.mark, height: Theme.mark).background(Alpine.ink.opacity(0.07), in: Circle())
                VStack(alignment: .leading, spacing: 2) {
                    Text("Shared by \(granter(mount))").foregroundStyle(Alpine.ink)
                    Text(trust.errorDescription ?? "").font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted).fixedSize(horizontal: false, vertical: true)
                    switch trust {
                    case .waiting:
                        Button(opening == mount.id ? "Opening…" : "Open") { open(mount) }.disabled(opening != nil)
                            .font(Theme.Text.footnote.weight(.semibold)).buttonStyle(.borderless)
                    case .changed(let change):
                        Button("Review") { step = .changed(change) }.font(Theme.Text.footnote.weight(.semibold)).buttonStyle(.borderless)
                    case .unchecked:
                        Button("Try again") { Task { await store.refreshMounts() } }.font(Theme.Text.footnote.weight(.semibold)).buttonStyle(.borderless)
                    case .unverified, .reseal:
                        EmptyView()
                    }
                }
            }
            .frame(minHeight: Theme.row).itemRow()
        } else {
            HStack(spacing: Alpine.Space.s3) {
                Image(systemName: "exclamationmark.triangle").foregroundStyle(Alpine.danger)
                    .frame(width: Theme.mark, height: Theme.mark).background(Alpine.dangerSoft, in: Circle())
                VStack(alignment: .leading, spacing: 2) {
                    Text("Shared by \(granter(mount))").foregroundStyle(Alpine.ink)
                    Text("Couldn’t open this. Ask \(granter(mount).split(separator: " ").first.map(String.init) ?? granter(mount)) to share it again.")
                        .font(Theme.Text.footnote).foregroundStyle(Alpine.danger)
                }
            }
            .frame(minHeight: Theme.row).itemRow()
        }
    }

    /* Open on a row that waits: the person's own act, which adds them back or follows them, then everything they shared opens. */
    private func open(_ mount: ShareMount) {
        opening = mount.id
        Task {
            do {
                try await store.vault.openWaiting(mount.share.granter)
            } catch GranterTrust.changed(let change) {
                step = .changed(change)
            } catch {
                if let words = ErrorWords.say(error, otherwise: "Try again.") { store.notify("Couldn’t open this. " + words) }
            }
            await store.refreshMounts()
            opening = nil
        }
    }

    /* MARK: By me */

    @ViewBuilder private func sharedByMe(_ given: [Outgoing]) -> some View {
        if let mineError, mine.isEmpty, adding.isEmpty {
            EmptyStateView(title: "Couldn’t load what’s shared", message: "Check your connection and try again.") {
                Button("Try again") { Task { await load() } }.buttonStyle(PrimaryCapsuleStyle())
            }
            .bareRow(top: Alpine.Space.s8)
            .accessibilityHint(mineError)
        } else if mineLoaded && mine.isEmpty && adding.isEmpty {
            EmptyStateView(title: "You haven’t shared anything yet")
                .bareRow(top: Alpine.Space.s8)
        } else if !mineLoaded {
            ProgressView().frame(maxWidth: .infinity).listRowBackground(Color.clear)
        } else {
            Section { ForEach(given) { row in outgoing(row) } }
        }
    }

    private func day(_ date: Date) -> String { date.formatted(.dateTime.day().month(.wide).locale(.dayMonth)) }

    @ViewBuilder private func outgoing(_ row: Outgoing) -> some View {
        HStack(spacing: Alpine.Space.s1) {
            if let item = row.item {
                Button { open(item) } label: { about(row) }
                    .buttonStyle(.plain)
                    .accessibilityHint(opens(item))
                Menu { menu(row) } label: {
                    Image(systemName: "ellipsis").foregroundStyle(Alpine.inkMuted).frame(width: 44, height: 44).contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
                .accessibilityLabel("More for \(name(item))")
            } else {
                about(row).accessibilityElement(children: .combine)
            }
        }
        .contextMenu { menu(row) }
        .itemRow()
    }

    private func about(_ row: Outgoing) -> some View {
        let turningOff = row.links.contains { store.keyChanges.ending.contains($0.id) }
        let ending = turningOff || row.shares.contains { store.keyChanges.ending.contains($0.id) }
        return HStack(spacing: Alpine.Space.s3) {
            if let item = row.item { FileMark(item: item) } else { Image(systemName: "questionmark.folder").frame(width: Theme.mark) }
            VStack(alignment: .leading, spacing: 2) {
                Text(row.item.map(name) ?? "Item outside this drive").foregroundStyle(Alpine.ink).lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
                // Never cut short at the largest text sizes: this is who can see it.
                AccessText.line(row.sharedWith(day: day), link: row.anyLink).font(Theme.Text.footnote).lineLimit(typeSize.isAccessibilitySize ? nil : 3)
            }
            Spacer(minLength: 0)
            if ending {
                Underway(turningOff ? "Turning off" : "Stopping")
            } else if let item = row.item, let fraction = store.opening[item.ref] {
                // Fetching to open, as on any row (NodeRow).
                ProgressView(value: fraction).progressViewStyle(.circular).controlSize(.small)
            }
        }
        .padding(.vertical, 6).frame(minHeight: Theme.row).contentShape(Rectangle())
    }

    /* A folder goes onto Shared's own stack, so Back leads to By me where it was left. */
    private func open(_ item: Opened) {
        guard item.isFolder else { Opener.open(item, store: store) { viewingMine = $0 }; return }
        store.openFromByMe = item
        openFamily = store.familyGroup(ofFolder: item.id)
        path.append(item)
    }

    /* The top folder reads as Files, as everywhere else in the app. */
    private func name(_ item: Opened) -> String { item.id == store.rootId ? "Files" : item.name }

    /* What a tap on a row does, for VoiceOver. */
    private func opens(_ item: Opened) -> String { item.isFolder ? "Opens the folder" : "Opens the file" }

    /* One row's menu, from its ellipsis and a long press: each link's copy, who can open it, then each way it is shared to stop. */
    @ViewBuilder private func menu(_ row: Outgoing) -> some View {
        if let item = row.item {
            Group {
                ForEach(row.links) { link in
                    Button(row.links.count == 1 ? "Copy link" : "Copy link · \(linkIs(link))", systemImage: "doc.on.doc") { copy(link, of: item) }
                }
                ForEach(row.adding) { entry in
                    Button("Copy link\(addsWith(entry, of: row))", systemImage: "doc.on.doc") { copy(entry, of: item) }
                }
                Button("Who can open", systemImage: "person.2") { action = .share(item) }
                if !item.isFolder { Button("Send a copy", systemImage: "square.and.arrow.up") { action = .sendCopy(item) } }
                Divider()
                ForEach(row.shares) { share in
                    Button("Stop sharing with \(row.name(of: share))", systemImage: "person.badge.minus", role: .destructive) { stopping = Stopping(item: item, share: share, linked: row.linked) }
                        .disabled(store.keyChanges.ending.contains(share.id))
                }
                ForEach(row.links) { link in
                    Button(row.links.count == 1 ? "Turn off link" : "Turn off link · \(linkIs(link))", systemImage: "minus.circle", role: .destructive) { stopping = Stopping(item: item, link: link) }
                        .disabled(store.keyChanges.ending.contains(link.id))
                }
                ForEach(row.adding) { entry in
                    Button("Turn off link\(addsWith(entry, of: row))", systemImage: "minus.circle", role: .destructive) { stopping = Stopping(item: item, addLink: entry, among: row.adding) }
                }
            }.menuItems()
        }
    }

    /* Which link, where an item has several: "opened 3 times · ends 12 October". */
    private func linkIs(_ link: LinkView) -> String {
        let words = describeLink(link)
        return words.prefix(1).lowercased() + words.dropFirst()
    }

    /* " “Photos”", or " · can add files · not used yet · ends 22 Jan": which of them, where the item has another or it has a title. */
    private func addsWith(_ entry: TitledAddLink, of row: Outgoing) -> String {
        if let title = entry.title, !title.isEmpty, row.adding.count(where: { $0.title == title }) == 1 { return " “\(title)”" }
        if row.links.count + row.adding.count == 1 { return "" }
        let words = AddLinkWords.describe(entry.link, titled: true, AddLinkWords.tellApart(entry, among: row.adding))
        return " · " + words.prefix(1).lowercased() + words.dropFirst()
    }

    private func copy(_ entry: TitledAddLink, of item: Opened) {
        Task {
            do {
                let url = try await store.vault.addLinkURL(entry.link, in: item.node.workspaceId)
                UIPasteboard.general.setItems([["public.url": url]], options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(120)])
                store.notify("Link copied")
            } catch {
                if let words = ErrorWords.say(error, otherwise: "Try again.") { store.notify("Couldn’t copy the link. " + words) }
            }
        }
    }

    private func copy(_ link: LinkView, of item: Opened) {
        Task {
            if let url = try? await store.vault.linkURL(link, for: item) {
                UIPasteboard.general.setItems([["public.url": url]], options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(120)])
                store.notify("Link copied")
            } else {
                store.notify("This link can’t be shown again. Turn it off and make a new one.")
            }
        }
    }

    private var stopTitle: String {
        guard let stopping else { return "" }
        if stopping.share == nil { return "Turn off this link?" }
        return "Stop sharing “\(name(stopping.item))”?"
    }

    private var stopMessage: String {
        guard let stopping else { return "" }
        if stopping.link != nil { return "It stops working for everyone who has it." }
        if let entry = stopping.addLink {
            let which = AddLinkWords.which(entry.title, AddLinkWords.tellApart(entry, among: stopping.among))
            return "Nobody can add files to “\(name(stopping.item))” with \(which) any more. What it brought stays."
        }
        let who = stopping.share.map { $0.grantee.name.isEmpty ? $0.grantee.email : $0.grantee.name } ?? ""
        if stopping.linked { return "Anyone with the link can still open it, \(who) too. Turn off the link to stop that." }
        return "\(who) can’t open it any more. Copies they downloaded stay with them."
    }

    private func stop() {
        guard let row = stopping else { return }
        let item = row.item
        stopping = nil
        Task {
            do {
                if let share = row.share {
                    try await store.revokeAndRotate(share, for: item)
                    store.notify(row.linked ? "Sharing stopped. The link still works."
                        : "\(share.grantee.name.isEmpty ? share.grantee.email : share.grantee.name) can’t open “\(item.name)” any more")
                } else if let link = row.link {
                    try await store.turnOffLink(link, for: item)
                    store.notify("Link turned off")
                } else if let entry = row.addLink {
                    // What it brought stays: to undo that too is offered in the folder's sheet, also after this.
                    try await store.vault.stopAddLink(entry.id, in: item.node.workspaceId)
                    store.addLinkChanges += 1
                    store.notify("Link turned off")
                }
            } catch let partly as any WholeSentence {
                // Stopped, or it may be: it says what is left and whose that is.
                store.say(partly)
            } catch {
                // A refusal in the server's words, as the share sheet says it; the connection only when nothing answered.
                if let words = ErrorWords.say(error, otherwise: "Try again.") {
                    store.notify((row.share == nil ? "Couldn’t turn the link off. " : "Couldn’t stop sharing. ") + words)
                }
            }
            // By me reads its list again when the answer changed (`loadKey`).
            await store.refreshSharing()
        }
    }

    private func load() async {
        if byMe {
            do {
                let vault = store.vault
                let offered = try await vault.addLinksOffered()
                let adds = offered ? try await vault.myAddLinks() : []
                mine = try await vault.sharedByMe()
                adding = adds
                store.showing(byMe: mine)
                mineError = nil
            } catch {
                // Left before it answered: what was shown stays.
                guard let words = ErrorWords.say(error) else { return }
                mineError = words
            }
            mineLoaded = true
        } else {
            await store.refreshMounts()?.value
        }
    }
}

/* Open a link someone sent: typed or pasted, then its page. */
private struct OpenLinkSheet: View {
    @Environment(\.dismiss) private var dismiss
    let open: (String) -> Void
    @State private var text = ""
    @FocusState private var typing: Bool

    private var link: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }
    /* A share's link by its look: anything else would only be told its end is missing. */
    private var isLink: Bool { link.contains("/s/") }

    var body: some View {
        NavigationStack {
            Form {
                HStack {
                    TextField("HushOS link", text: $text).focused($typing)
                        .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                        .submitLabel(.go).foregroundStyle(Alpine.ink).onSubmit(go)
                    // The system's own button: it reads the clipboard without asking, only when pressed.
                    PasteButton(supportedContentTypes: [.url, .plainText]) { clips in
                        guard let clip = clips.first else { return }
                        // A copied link is an address, not text, here (Copy link) as in a browser.
                        if clip.canLoadObject(ofClass: URL.self) {
                            _ = clip.loadObject(ofClass: URL.self) { url, _ in
                                if let words = url?.absoluteString { Task { @MainActor in text = words } }
                            }
                        } else {
                            _ = clip.loadObject(ofClass: String.self) { words, _ in
                                if let words { Task { @MainActor in text = words } }
                            }
                        }
                    }
                    .labelStyle(.titleOnly).buttonBorderShape(.capsule).tint(Alpine.primaryFill)
                }
                .alpineRow()
            }
            .alpineGrouped()
            .navigationTitle("Open a link")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) { Button("Open", action: go).disabled(!isLink) }
            }
            .onAppear { typing = true }
        }
        .presentationDetents([.medium, .large])
    }

    private func go() {
        guard isLink else { return }
        let link = link
        dismiss()
        open(link)
    }
}

/* MARK: A link someone pasted or opened */

/*
 * The password gate, then the folder or file behind the link: "Opened from a link",
 * Save a copy up front, Report in the More menu. Files open in Quick Look as before.
 * A link that won't open says why: turned off or ended, cut short, or no connection.
 */
struct LinkBrowserView: View {
    @Environment(AppModel.self) private var model
    @Environment(DriveStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let url: String
    /* The copies `preview` shows, here and in the folders inside the link; this page is `level` folders in. */
    let copies: PageCopies
    var level = 0
    var folder: Opened? = nil
    var vault: LinkVault? = nil

    enum Problem { case gone, incomplete, failed, damaged }

    /* What is on screen: one opening of the link, replaced whole. */
    private struct Shown: Identifiable {
        let vault: LinkVault
        let item: Opened
        let contents: FolderContents
        var id: String { item.id }
    }

    @State private var shown: Shown?
    /* The link, while it wants its password. */
    @State private var asking: LinkVault?
    @State private var unlocking = false
    /* The link being read, one at a time: the next one ends it, and so does leaving the page. */
    @State private var reading: Task<Void, Never>?
    @State private var wrongPassword = false
    @State private var password = ""
    @State private var problem: Problem?
    @State private var preview: URL?
    @State private var downloading: String?
    /* What a report is being written about: as it was when it was started, whatever the page reads meanwhile. */
    @State private var reporting: Shown?
    @State private var retyped = ""
    /* The whole link pasted on "This link is incomplete", which replaces the one that came in. */
    @State private var replaced: String?

    private var name: String { (shown?.item ?? folder)?.name ?? "Shared link" }
    private var address: String { replaced ?? url }

    private func reopen() {
        let text = retyped.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        // A hushos:// link is rebuilt on this server's address; anything else is taken as typed.
        if let link = URL(string: text), case .success(.share(let rebuilt)) = AppLinks.parse(link, server: model.origin) {
            replaced = rebuilt
        } else {
            replaced = text
        }
        retyped = ""
        (problem, shown) = (nil, nil)
        Task { await start() }
    }

    var body: some View {
        List {
            if let problem {
                problemView(problem).bareRow(top: Alpine.Space.s8)
            } else if asking != nil {
                gate
            } else if let shown {
                let current = shown.item, children = shown.contents.items, unreadable = shown.contents.unreadable
                Section {
                    VStack(alignment: .leading, spacing: Alpine.Space.s3) {
                        let count = children.count + unreadable.count
                        AccessText.line("Opened from a link\(current.isFolder ? " · \(count == 1 ? "1 item" : "\(count) items")" : "")", link: true)
                            .font(Theme.Text.footnote)
                        Button { save() } label: { Label("Save a copy to My files", systemImage: "plus.square.on.square").frame(maxWidth: .infinity) }
                            .buttonStyle(PrimaryCapsuleStyle())
                    }
                    .padding(.horizontal, Alpine.Space.s1)
                    .bareRow(top: Alpine.Space.s1, bottom: 0)
                }
                Section {
                    if !current.isFolder {
                        fileRow(current, of: shown.vault)
                    } else if children.isEmpty && unreadable.isEmpty {
                        EmptyStateView(title: "This folder is empty").bareRow(top: Alpine.Space.s12)
                    }
                    if current.isFolder {
                        ForEach(children) { child in
                            if child.isFolder {
                                NavigationLink(value: LinkTarget(url: address, folder: child, level: level + 1, copies: copies, vault: shown.vault)) { linkRow(child) }.itemRow()
                            } else {
                                fileRow(child, of: shown.vault)
                            }
                        }
                        ForEach(unreadable) { item in UnreadableRow(item: item).itemRow() }
                    }
                }
            } else if folder != nil {
                ProgressView().frame(maxWidth: .infinity).listRowBackground(Color.clear)
            } else {
                ProgressView("Opening the link").frame(maxWidth: .infinity).listRowBackground(Color.clear)
            }
        }
        .listStyle(.insetGrouped)
        .alpineGrouped()
        .environment(\.defaultMinListRowHeight, 1)
        .listSectionSpacing(Alpine.Space.s4)
        .navigationTitle(name)
        .screenChrome(title: name) {
            if shown != nil {
                Menu {
                    Group {
                        Button("Save a copy to My files", systemImage: "plus.square.on.square") { save() }
                        Divider()
                        Button("Report", systemImage: "flag") { reporting = shown }
                    }.menuItems()
                } label: { HeaderIcon(symbol: "ellipsis") }
                .accessibilityLabel("More")
            }
        }
        .sheet(item: $reporting) { what in
            ReportSheet(item: what.item, from: nil) { category, reason, email in
                try await what.vault.report(what.item, category: category, reason: reason, email: email)
            }
        }
        // Let go as Quick Look itself closes: in a tab that isn't shown (a link opened over it) no onChange runs.
        .quickLookPreview(Binding { preview } set: { url in
            preview = url
            if url == nil { copies.page(level).closed() }
        })
        .onDisappear {
            reading?.cancel()
            TemporaryCopies.brokeOff(nil)
        }
        .task { await start() }
    }

    private var gate: some View {
        Group {
            Section {
                VStack(spacing: Alpine.Space.s3) {
                    Text("This link has a password").font(Theme.Text.title).foregroundStyle(Alpine.ink)
                    Text("Ask whoever shared it for the password.").font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted)
                        .multilineTextAlignment(.center)
                }
                .frame(maxWidth: .infinity).padding(.horizontal, Alpine.Space.s6)
                .bareRow(top: Alpine.Space.s8)
            }
            Section {
                RevealingSecureField(placeholder: "Password", text: $password, content: nil) { Task { await unlock() } }.alpineRow()
            } footer: {
                if wrongPassword { Text("That password didn’t work. Check it and try again.").foregroundStyle(Alpine.danger) }
            }
            BareSection {
                Button { Task { await unlock() } } label: { Text("Open").frame(maxWidth: .infinity) }
                    .buttonStyle(PrimaryCapsuleStyle()).disabled(password.isEmpty || unlocking)
            }
        }
    }

    @ViewBuilder private func problemView(_ problem: Problem) -> some View {
        switch problem {
        case .gone:
            EmptyStateView(title: "This link no longer works",
                           message: "It was turned off or has ended. Ask for a new link.")
        case .incomplete:
            EmptyStateView(title: "This link is incomplete",
                           message: "The end of the link is missing. Paste the whole link.") {
                // The same paste field as Shared's: the whole link opens here, in place of the broken one.
                HStack(spacing: Alpine.Space.s2) {
                    Image(systemName: "doc.on.clipboard").foregroundStyle(Alpine.inkMuted).accessibilityHidden(true)
                    TextField("Paste the whole link", text: $retyped)
                        .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                        .foregroundStyle(Alpine.ink)
                        .onSubmit(reopen)
                    Button("Open", action: reopen).buttonStyle(PrimaryCapsuleStyle())
                        .disabled(retyped.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
                .padding(.leading, Alpine.Space.s4).padding(.trailing, 4).padding(.vertical, 4)
                .background(Alpine.surface, in: Capsule())
                .highContrastEdge(Capsule())
            }
        case .failed:
            EmptyStateView(title: "This link couldn’t be opened",
                           message: "Check your connection, or ask for a new link.") {
                Button("Try again") { self.problem = nil; Task { await start() } }.buttonStyle(PrimaryCapsuleStyle())
            }
        case .damaged:
            // The key opened and what it opens didn't: trying again, or another password, changes nothing.
            EmptyStateView(title: "This link couldn’t be opened", message: LinkItemUnreadable().errorDescription ?? "")
        }
    }

    private func linkRow(_ item: Opened) -> some View {
        HStack(spacing: Alpine.Space.s3) {
            if item.isFolder {
                FolderGlyph(folder: item).frame(width: Theme.mark * 0.9, height: Theme.mark * 0.9 * 46 / 56).frame(width: Theme.mark, height: Theme.mark)
            } else {
                PageGlyph(label: FileMark.label(for: item), name: item.name).frame(width: Theme.mark * 0.66, height: Theme.mark * 0.66 * 54 / 44).frame(width: Theme.mark, height: Theme.mark)
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(item.name).foregroundStyle(Alpine.ink).lineLimit(1)
                Text([item.size.map { formatBytes(Int64($0)) }, changedLabel(item.modified)].compactMap { $0 }.joined(separator: " · "))
                    .font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted).lineLimit(1)
            }
            Spacer(minLength: 0)
            if downloading == item.id { ProgressView().controlSize(.small) }
        }
        .frame(minHeight: Theme.row).contentShape(Rectangle())
    }

    private func fileRow(_ item: Opened, of vault: LinkVault) -> some View {
        Button {
            // This page's own, taken as it is tapped: one left by then has none to show it with.
            let page = copies.page(level)
            Task { await openFile(item, of: vault, on: page) }
        } label: { linkRow(item) }
            .buttonStyle(.plain)
            .contextMenu {
                Group {
                    Button("Send a copy", systemImage: "square.and.arrow.up") {
                        let session = store.beginSession()
                        Task {
                            guard let copy = await linkFile(item, of: vault), let session, store.stands(session) else { return }
                            HandedCopy.present(copy)
                        }
                    }
                    Button("Save a copy to My files", systemImage: "plus.square.on.square") {
                        Task { await store.saveCopy(item, from: vault) }
                    }
                }.menuItems()
            }
            .itemRow()
    }

    private func save() {
        guard let shown else { return }
        Task { await store.saveCopy(shown.item, from: shown.vault) }
    }

    private func classify(_ error: Error) -> Problem {
        if error is LinkItemUnreadable { return .damaged }
        if case DriveAPIError.notFound = error { return .gone }
        if case DriveAPIError.transport = error { return .failed }
        if case DriveAPIError.server(let status, _) = error, status == 404 || status == 410 { return .gone }
        return .failed
    }

    private func start() async { await next { await read() } }

    /* With the password as it is now, once at a time. */
    private func unlock() async {
        guard !unlocking else { return }
        unlocking = true
        let typed = password
        await next { await unlock(with: typed) }
        unlocking = false
    }

    private func next(_ read: @escaping @MainActor () async -> Void) async {
        reading?.cancel()
        let now = Task { await read() }
        reading = now
        await now.value
    }

    /*
     * The link as it is now, also whether it wants a password: as it is opened, for a folder inside it, and back on this page from
     * one or from another tab. What was typed of a password stays. Not reached, what is here stays as it was.
     */
    private func read() async {
        do {
            let vault: LinkVault, root: Opened?
            if let old = asking ?? shown?.vault ?? self.vault {
                (vault, root) = try await old.anew()
            } else {
                // The URL itself didn't parse: usually the key after the # was cut off.
                guard let made = try? LinkVault(origin: model.origin, url: address) else {
                    problem = .incomplete
                    return
                }
                (vault, root) = (made, try await made.needsPassword() ? nil : try await made.open(password: nil))
            }
            if let root { return try await show(folder ?? root, of: vault) }
            if !Task.isCancelled { (asking, shown, problem) = (vault, nil, nil) }
        } catch DriveAPIError.transport where asking != nil || shown != nil {} catch { fail(error) }
    }

    private func unlock(with typed: String) async {
        guard let old = asking else { return }
        // Checked against the link as it is now, which may have another password than when it was asked for, or none.
        let vault: LinkVault, root: Opened
        do {
            let now = try await old.anew()
            if let root = now.root { return try await show(folder ?? root, of: now.vault) }
            vault = now.vault
        } catch { return fail(error) }
        do { root = try await vault.open(password: typed) } catch is LinkItemUnreadable {
            if !Task.isCancelled { (asking, problem) = (nil, .damaged) }
            return
        } catch {
            guard !Task.isCancelled else { return }
            wrongPassword = true
            if password == typed { password = "" }
            return
        }
        do { try await show(folder ?? root, of: vault) } catch { fail(error) }
    }

    /* `item` of that vault, put on screen whole: never a row of one opening beside the keys of another. */
    private func show(_ item: Opened, of vault: LinkVault) async throws {
        let contents = item.isFolder ? try await vault.contents(of: item.id) : FolderContents(), now = await vault.item(item.id) ?? item
        guard !Task.isCancelled else { return }
        shown = Shown(vault: vault, item: now, contents: contents)
        (asking, problem, wrongPassword, password) = (nil, nil, false, "")
    }

    private func fail(_ error: Error) {
        if !Task.isCancelled, !ErrorWords.isCancellation(error) { (asking, shown, problem) = (nil, nil, classify(error)) }
    }

    private func openFile(_ item: Opened, of vault: LinkVault, on page: PageCopy) async {
        let tap = store.tapped.tap(item.ref)
        defer { store.tapped.ended(item.ref, tap) }
        // Another was tapped since, which is shown; or the app locked; or this page was left.
        guard let file = await linkFile(item, of: vault), file.stands, store.tapped.isLast(tap), page.show(file) else { return }
        preview = file.file
    }

    /* The plain file behind a link's row, fetched once per version. */
    private func linkFile(_ item: Opened, of vault: LinkVault) async -> CopyUse? {
        // Per version: a replaced file is fetched anew, and a resumed partial never mixes two versions.
        let copy = TemporaryCopies.use(TemporaryCopies.linkFolder(itemId: item.id, version: item.node.currentVersion?.id ?? "none"), item.name,
                                       gate: TemporaryCopies.copyGate(familyWorkspace: nil))
        downloading = item.id
        defer { if downloading == item.id { downloading = nil } }
        do {
            try await copy.whole { copy in try await vault.download(item, to: copy.file, gate: copy.gate) }
            TemporaryCopies.brokeOff(nil)
            return copy
        } catch {
            // Asked for again, it goes on where it stopped.
            TemporaryCopies.brokeOff(copy)
            if let words = ErrorWords.say(error, otherwise: "Try again.") { store.notify("Couldn’t open “\(item.name)”. " + words) }
            return nil
        }
    }
}

/* A link opened over Shared. Opened again, it is another page. */
struct OpenLink: Hashable {
    let url: String
    let copies = PageCopies()

    init(_ url: String) { self.url = url }
    static func == (one: OpenLink, other: OpenLink) -> Bool { one.copies === other.copies }
    func hash(into hasher: inout Hasher) { hasher.combine(ObjectIdentifier(copies)) }
}

/* A folder inside a link, `level` folders in, and what it opens with. */
struct LinkTarget: Hashable {
    let url: String
    let folder: Opened
    let level: Int
    let copies: PageCopies
    let vault: LinkVault

    static func == (one: LinkTarget, other: LinkTarget) -> Bool { one.folder == other.folder && one.level == other.level && one.vault === other.vault }
    func hash(into hasher: inout Hasher) { hasher.combine(folder); hasher.combine(ObjectIdentifier(vault)) }
}

/* MARK: Report */

/*
 * Reporting something shared or linked, with the web's words: the people who run this
 * HushOS can then open it, and whoever shared it isn't told who reported it.
 */
struct ReportSheet: View {
    @Environment(\.dismiss) private var dismiss
    let item: Opened
    var from: String?
    /* By their first name; somebody no name is known of, as they are. */
    private var teller: String {
        guard let from else { return "Whoever shared it" }
        return from == "Whoever sent it" ? from : from.split(separator: " ").first.map(String.init) ?? from
    }
    let submit: (String, String, String?) async throws -> Bool

    static let categories: [(id: String, label: String)] = [
        ("csam", "Child sexual abuse material"),
        ("terrorism", "Terrorist or violent extremist content"),
        ("ncii", "Intimate images shared without consent"),
        ("malware", "Malware or phishing"),
        ("copyright", "Copyright infringement"),
        ("harassment", "Harassment or threats"),
        ("other", "Something else"),
    ]

    @State private var category = ""
    @State private var reason = ""
    @State private var email = ""
    @State private var pending = false
    @State private var error = ""
    @State private var done: Bool?

    var body: some View {
        NavigationStack {
            Form {
                if let duplicate = done {
                    Section {
                        VStack(spacing: Alpine.Space.s3) {
                            Image(systemName: "checkmark.circle").font(.largeTitle).foregroundStyle(Alpine.success)
                                .frame(width: 64, height: 64).background(Alpine.successSoft, in: Circle())
                            Text(duplicate ? "Already reported" : "Report sent").font(Theme.Text.title).foregroundStyle(Alpine.ink)
                            Text(duplicate
                                 ? "You already reported this. There’s nothing more to do."
                                 : "Thank you. The people who run this HushOS will look at it.")
                                .font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted).multilineTextAlignment(.center)
                        }
                        .frame(maxWidth: .infinity).listRowBackground(Color.clear)
                    }
                } else {
                    Section {} header: {
                        Text("If you report it, the people who run this HushOS can open \(item.isFolder ? "this folder, everything in it and anything added later" : "this file and its earlier versions"). \(teller) isn’t told.")
                            .font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted).textCase(nil)
                    }
                    Section {
                        Picker("What is it?", selection: $category) {
                            Text("Choose what it is").tag("")
                            ForEach(Self.categories, id: \.id) { Text($0.label).tag($0.id) }
                        }
                        .pickerStyle(.menu)
                        .alpineRow()
                    }
                    Section {
                        TextField("What you saw, and where inside it", text: $reason, axis: .vertical).lineLimit(3 ... 8).alpineRow()
                    } header: { FieldLabel("What’s wrong with it?") }
                    Section {
                        TextField("Your email (optional)", text: $email).keyboardType(.emailAddress).textInputAutocapitalization(.never).alpineRow()
                    } footer: {
                        Text("Only if you want to hear back.").foregroundStyle(Alpine.inkMuted)
                    }
                    if !error.isEmpty { Section { Text("Couldn’t send the report. \(error)").foregroundStyle(Alpine.danger).alpineRow() } }
                    Section {
                        Button { send() } label: { Text(pending ? "Sending…" : "Send report").frame(maxWidth: .infinity) }
                            .buttonStyle(PrimaryCapsuleStyle())
                            .disabled(pending || category.isEmpty || reason.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                    .listRowBackground(Color.clear).listRowInsets(EdgeInsets())
                }
            }
            .alpineGrouped()
            .scrollDismissesKeyboard(.immediately)
            .navigationTitle("Report “\(item.name)”")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: done == nil ? .cancellationAction : .confirmationAction) { Button(done == nil ? "Cancel" : "Done") { dismiss() } }
                if done == nil {
                    ToolbarItem(placement: .confirmationAction) {
                        Button(pending ? "Sending…" : "Send") { send() }
                            .disabled(pending || category.isEmpty || reason.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
            }
        }
        .presentationDetents([.large])
    }

    private func send() {
        pending = true
        error = ""
        Task {
            do {
                done = try await submit(category, reason.trimmingCharacters(in: .whitespacesAndNewlines), email.isEmpty ? nil : email)
            } catch {
                if let words = ErrorWords.say(error) { self.error = words }
            }
            pending = false
        }
    }
}
