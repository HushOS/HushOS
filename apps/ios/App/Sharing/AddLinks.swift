import HushOSKit
import SwiftUI
import UIKit

/*
 * Links that let whoever has them add files to a folder and see nothing of it, as their maker makes and manages them
 * (docs/editable-links-design.md 7, 8 and 10): the share sheet's New link and its rows, changing one, turning one off with
 * what it brought, and those left in a folder this person may not share. Shown only where the server offers them.
 */

/* Whose links these are and who may act on them, in the words of the folder's family. */
@MainActor struct AddLinkPeople {
    let store: DriveStore
    let folder: Opened

    private var groupId: String? { store.familyAreaGroups[folder.node.workspaceId.lowercased()] }
    private var inFamily: Bool { store.isFamily(folder) }
    var manager: Bool { groupId.map(store.manages) ?? false }

    private func name(_ id: String) -> String { groupId.flatMap { store.memberNames($0)[id.lowercased()] } ?? "someone else" }
    /* Another member's name on their live link; nil on one's own. */
    func maker(_ link: AddLinkView) -> String? { link.maker == nil ? name(link.madeById) : nil }
    /* "you" too, of one that is over; nil outside a family. */
    func makerEnded(_ id: String) -> String? {
        guard inFamily else { return nil }
        return store.vault.isMe(id) ? "you" : name(id)
    }
    /* Its maker, and whoever manages the family. */
    func mayEnd(_ link: AddLinkView) -> Bool { link.maker != nil || manager }
    /* Who may change or end a share, or a link to view. */
    var rights: ShareRights { store.vault.shareRights(inFamily: inFamily, manager: manager) }

    func ended(_ links: FolderAddLinks) -> [AddLinkWords.EndedRow] { AddLinkWords.endedRows(links.ended, nameOf: makerEnded) }
}

/* What a question is about: a live link by its id, or one that is over with its number in the list. */
struct AddLinkQuestion: Identifiable {
    let linkId: String
    var live: TitledAddLink?
    var number: Int?
    var id: String { linkId }
}

// MARK: Fields

/* When a link ends. One that lets people add files always does. */
enum LinkEnd: Hashable {
    case keep, never, days(Int)

    static let all: [LinkEnd] = [.never, .days(7), .days(30), .days(365)]
    static let some: [LinkEnd] = [.days(7), .days(30), .days(365)]

    var label: String {
        switch self {
        case .keep, .never: "Never"
        case .days(365): "A year"
        case .days(let count): "\(count) days"
        }
    }
    var date: Date? {
        guard case .days(let count) = self else { return nil }
        return Calendar.current.date(byAdding: .day, value: count, to: .now)
    }
}

/* One of a few, with its check. */
private struct ChoiceRow: View {
    let label: String
    let on: Bool
    let choose: () -> Void

    var body: some View {
        Button(action: choose) {
            HStack {
                Text(label).foregroundStyle(Alpine.ink)
                Spacer()
                if on { Image(systemName: "checkmark").fontWeight(.semibold).foregroundStyle(Alpine.primary) }
            }
            .contentShape(Rectangle())
        }
        .accessibilityAddTraits(on ? .isSelected : [])
        .alpineRow()
    }
}

private struct TitleSection: View {
    @Binding var title: String

    var body: some View {
        Section {
            TextField("Title", text: $title, prompt: Text("None")).foregroundStyle(Alpine.ink).alpineRow()
        } header: { FieldLabel("Title (optional)") } footer: { Text("Shown to whoever opens the link.") }
    }
}

private struct SpaceSection: View {
    @Environment(DriveStore.self) private var store
    let folder: Opened
    @Binding var space: AddLinkSpace

    /* Whose storage it takes: somebody's own files draw from their family's too, on its plan. */
    private var whose: String {
        if store.isFamily(folder) || store.accountAllowance?.pool != nil { return "the family’s" }
        return store.accountAllowance == nil ? "the" : "your"
    }

    var body: some View {
        Section {
            Picker("Space it may use", selection: $space.choice) {
                ForEach(AddLinkSpace.amounts, id: \.self) { Text("\($0) GB").tag(AddLinkSpace.Choice.gigabytes($0)) }
                Text("Custom").tag(AddLinkSpace.Choice.custom)
                Text("No limit").tag(AddLinkSpace.Choice.none)
            }
            .pickerStyle(.menu).tint(Alpine.primary).foregroundStyle(Alpine.ink).alpineRow()
            if space.choice == .custom {
                HStack {
                    TextField("Amount in GB", text: $space.typed, prompt: Text("0.1 or more")).keyboardType(.decimalPad).foregroundStyle(Alpine.ink)
                    Text("GB").foregroundStyle(Alpine.inkMuted)
                }
                .alpineRow()
            }
        } footer: {
            if space.choice == .none { Text("It can use \(whose) storage until that is nearly full.") }
        }
    }
}

/* Whoever holds a link can guess its password offline: the core refuses fewer than 8 characters (counted as it counts them). */
private func tooShort(_ password: String) -> Bool {
    !password.trimmingCharacters(in: .whitespaces).isEmpty && password.precomposedStringWithCanonicalMapping.unicodeScalars.count < 8
}
private let shortWords = "Use at least 8 characters for the password."

// MARK: New link

/* What a new link is for, asked where a folder can have more than one kind. One to view is made by the sheet as ever (`view`). */
struct NewLinkSheet: View {
    @Environment(DriveStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let folder: Opened
    let view: (_ password: String?, _ expiresAt: Date?) -> Void
    let made: (AddLinkView, URL) async -> Void

    @State private var adds = false
    @State private var title = ""
    @State private var password = ""
    /* As chosen for each kind: one to view needs no end, one that writes has one. */
    @State private var viewEnds = LinkEnd.never
    @State private var addEnds = LinkEnd.days(30)
    /* Settled as the field appears: storage read later doesn't move it. */
    @State private var space: AddLinkSpace?
    @State private var making = false
    @State private var error = ""
    @State private var gone = false

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    ChoiceRow(label: "Can view", on: !adds) { adds = false }
                    ChoiceRow(label: "Can add files", on: adds) {
                        adds = true
                        if space == nil { space = .first(quotaBytes: store.accountAllowance.flatMap { Int64($0.quotaBytes) }, inFamily: store.isFamily(folder)) }
                    }
                } footer: {
                    Text(adds ? "Anyone with the link can add files. They can’t see what’s here." : "Anyone with the link can view what’s here.")
                }
                if adds { TitleSection(title: $title) }
                Section {
                    ForEach(adds ? LinkEnd.some : LinkEnd.all, id: \.self) { end in
                        ChoiceRow(label: end.label, on: (adds ? addEnds : viewEnds) == end) { if adds { addEnds = end } else { viewEnds = end } }
                    }
                } header: { FieldLabel("Ends") }
                Section {
                    RevealingSecureField(placeholder: "None", text: $password, content: nil).alpineRow()
                } header: { FieldLabel("Password (optional)") }
                if adds, let space { SpaceSection(folder: folder, space: Binding(get: { space }, set: { self.space = $0 })) }
                if !error.isEmpty { Section { Text(error).foregroundStyle(Alpine.danger).alpineRow() } }
            }
            .alpineGrouped()
            .navigationTitle("New link")
            .navigationSubtitle(Text(folder.name))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) { Button(making ? "Making…" : "Make link") { make() }.disabled(making) }
            }
            .onAppear { gone = false }
            .onDisappear { gone = true }
        }
    }

    private func make() {
        error = ""
        guard !tooShort(password) else { error = shortWords; return }
        let password = password.trimmingCharacters(in: .whitespaces).isEmpty ? nil : password
        guard adds else {
            dismiss()
            return view(password, viewEnds.date)
        }
        guard let bytes = space?.bytes, let end = addEnds.date else { error = AddLinkSpace.noAmount; return }
        making = true
        let (folder, title) = (folder, title)
        Task {
            do {
                try await store.vault.requireMayShare(folder)
                let link = try await store.vault.createAddLink(for: folder, AddLinkChoices(title: title, password: password, spaceLimit: bytes, expiresAt: end))
                store.addLinkChanges += 1
                await made(link.link, link.url)
                if !gone { dismiss() }
            } catch {
                if let words = ErrorWords.say(error) {
                    if gone { store.notify("Couldn’t make a link. " + words, important: true) } else { self.error = words }
                }
            }
            making = false
        }
    }
}

// MARK: One of them

/* One link as a row: what it brought, how it has been used, Copy link, and the rest in a menu. Another member's is only named. */
struct AddLinkCard: View {
    @Environment(DriveStore.self) private var store
    let folder: Opened
    let entry: TitledAddLink
    /* All the folder has, itself included: what it is told apart from. */
    let among: [TitledAddLink]
    let url: URL?
    let working: Bool
    let change: () -> Void
    let turnOff: () -> Void
    @State private var copied = false
    @State private var qr = false

    private var link: AddLinkView { entry.link }
    private var own: Bool { link.maker != nil }

    var body: some View {
        let people = AddLinkPeople(store: store, folder: folder)
        VStack(alignment: .leading, spacing: Alpine.Space.s3) {
            HStack(spacing: Alpine.Space.s3) {
                Image(systemName: "link").font(.body.weight(.semibold)).foregroundStyle(Alpine.primary)
                AddLinkWordsView(entry: entry, among: among, by: people.maker(link))
                Spacer(minLength: 0)
                if working { Underway("Turning off") } else if people.mayEnd(link) { Menu {
                    Group {
                        if own {
                            Button("Change link", systemImage: "slider.horizontal.3", action: change)
                            Button(qr ? "Hide QR code" : "Show as QR code", systemImage: "qrcode") { qr.toggle() }.disabled(url == nil)
                            if let url { Button("Send the link", systemImage: "square.and.arrow.up") { LinkShare.present(url) } }
                            Divider()
                        }
                        Button("Turn off link", systemImage: "minus.circle", role: .destructive, action: turnOff)
                    }.menuItems()
                } label: {
                    Image(systemName: "ellipsis").font(.body.weight(.semibold)).foregroundStyle(Alpine.primary).frame(width: 36, height: 36)
                }
                .accessibilityLabel("More for this link") }
            }
            if own {
                Button { copy() } label: {
                    Label(copied ? "Copied" : "Copy link", systemImage: copied ? "checkmark" : "doc.on.doc").frame(maxWidth: .infinity)
                }
                .buttonStyle(SecondaryCapsuleStyle())
                .disabled(working || url == nil)
            }
            if qr, own, let url {
                VStack(spacing: Alpine.Space.s2) {
                    BrandQRCode(text: url.absoluteString, dots: true, label: "QR code for the link").frame(width: 180, height: 180)
                    Text("Whoever scans it, or a saved copy, can add files to “\(folder.name)”\(link.hasPassword ? " with the password" : "") until the link ends.")
                        .font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted).multilineTextAlignment(.center)
                }
                .frame(maxWidth: .infinity).padding(Alpine.Space.s4)
                .background(Alpine.ground, in: RoundedRectangle(cornerRadius: Alpine.Radius.card))
            }
        }
        .padding(.vertical, Alpine.Space.s2)
        .alignmentGuide(.listRowSeparatorLeading) { _ in 0 }  // Else it starts at the button's words.
    }

    private func copy() {
        guard let url else { return }
        UIPasteboard.general.setItems([["public.url": url]], options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(120)])
        copied = true
        let until = parseDate(link.expiresAt).map { " until \(AddLinkWords.day($0))" } ?? ""
        store.notify("Link copied. Anyone with it can add files to “\(folder.name)”\(until).")
        Task {
            try? await Task.sleep(for: .seconds(2))
            copied = false
        }
    }
}

/* The two lines that say which link it is. */
struct AddLinkWordsView: View {
    let entry: TitledAddLink
    let among: [TitledAddLink]
    let by: String?

    var body: some View {
        let title = entry.title.flatMap { $0.isEmpty ? nil : $0 }
        VStack(alignment: .leading, spacing: 2) {
            Text(title ?? "Anyone with the link can add files").font(Theme.Text.callout.weight(.semibold)).foregroundStyle(Alpine.ink)
            Text(AddLinkWords.describe(entry.link, titled: title != nil, by: by, AddLinkWords.tellApart(entry, among: among)))
                .font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted)
        }
    }
}

/* A link that is over, while something it did can still be undone. */
struct EndedAddLinkRow: View {
    let row: AddLinkWords.EndedRow
    let working: Bool
    let undo: () -> Void

    var body: some View {
        HStack(spacing: Alpine.Space.s3) {
            Image(systemName: "link").font(.body.weight(.semibold)).foregroundStyle(Alpine.inkMuted)
            VStack(alignment: .leading, spacing: 2) {
                Text(row.name).font(Theme.Text.callout.weight(.semibold)).foregroundStyle(Alpine.ink)
                Text(row.line).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted)
            }
            Spacer(minLength: 0)
            if working { Underway("Undoing") } else {
                Button("Undo", action: undo).font(Theme.Text.callout.weight(.semibold)).foregroundStyle(Alpine.primary).buttonStyle(.borderless)
                    .accessibilityLabel("Undo its changes")
            }
        }
        .padding(.vertical, Alpine.Space.s2)
    }
}

// MARK: Changing one

struct AddLinkOptionsSheet: View {
    @Environment(DriveStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let folder: Opened
    let opened: TitledAddLink
    let turnOff: () -> Void
    let changed: () async -> Void

    /* As it is now: read again after a refusal, with what was typed left as it is. */
    @State private var now: TitledAddLink?
    /* Nil until something is typed. */
    @State private var typed: String?
    @State private var password = ""
    @State private var removing = false
    @State private var ends = LinkEnd.keep
    @State private var chosen: AddLinkSpace?
    @State private var saving = false
    @State private var error = ""
    @State private var gone = false

    private var entry: TitledAddLink { now ?? opened }
    private var link: AddLinkView { entry.link }
    private var removePassword: Bool { removing && link.hasPassword }

    private var change: AddLinkChange {
        var change = AddLinkChange()
        if let typed, typed != entry.title ?? "" { change.title = .to(typed) }
        if removePassword { change.password = .to(nil) } else if !password.trimmingCharacters(in: .whitespaces).isEmpty { change.password = .to(password) }
        if let end = ends.date { change.expiresAt = .to(end) }
        if let chosen, let bytes = chosen.bytes, bytes.map({ String($0) }) != link.spaceLimit { change.spaceLimit = .to(bytes) }
        return change
    }
    private var noAmount: Bool { chosen != nil && chosen?.bytes == nil }

    var body: some View {
        NavigationStack {
            Form {
                TitleSection(title: Binding(get: { typed ?? entry.title ?? "" }, set: { typed = $0 }))
                Section {
                    ChoiceRow(label: parseDate(link.expiresAt).map { AddLinkWords.day($0) } ?? "", on: ends == .keep) { ends = .keep }
                    ForEach(LinkEnd.some, id: \.self) { end in ChoiceRow(label: end.label, on: ends == end) { ends = end } }
                } header: { FieldLabel("Ends") }
                Section {
                    RevealingSecureField(placeholder: link.hasPassword ? "Keep the current password" : "None", text: $password, content: nil)
                        .disabled(removePassword).alpineRow()
                    if link.hasPassword { Toggle("Remove the password", isOn: $removing).tint(Alpine.primaryFill).alpineRow() }
                } header: { FieldLabel("Password") }
                SpaceSection(folder: folder, space: Binding(get: { chosen ?? AddLinkSpace(of: link.spaceLimit) }, set: { chosen = $0 }))
                if !error.isEmpty { Section { Text(error).foregroundStyle(Alpine.danger).alpineRow() } }
                Section { Button("Turn off link", role: .destructive) { dismiss(); turnOff() }.alpineRow() }
            }
            .alpineGrouped()
            .navigationTitle("Change link")
            .navigationSubtitle(Text(folder.name))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(saving ? "Saving…" : "Save") { save() }.disabled(saving || (change.changesNothing && !noAmount))
                }
            }
            .onAppear { gone = false }
            .onDisappear { gone = true }
        }
    }

    private func save() {
        error = ""
        guard removePassword || !tooShort(password) else { error = shortWords; return }
        guard !noAmount else { error = AddLinkSpace.noAmount; return }
        saving = true
        let (change, link, workspace) = (change, link, folder.node.workspaceId)
        Task {
            do {
                _ = try await store.vault.updateAddLink(link, in: workspace, change)
                store.addLinkChanges += 1
                await changed()
                store.notify("Link updated")
                if !gone { dismiss() }
            } catch {
                if let words = ErrorWords.say(error) {
                    if gone { store.notify("Couldn’t change the link. " + words, important: true) } else { self.error = words }
                }
                // Changed on another device since, it may be: the next try is held to what it is now.
                if let again = try? await store.vault.addLinks(of: folder).links.first(where: { $0.id == link.id }) { now = again }
            }
            saving = false
        }
    }
}

// MARK: Turning one off

extension DriveStore {
    /* Turns one off, with `undo` what it did too, and says how it went. Nothing it did opens anything, so no key changes with it. */
    func endAddLink(_ linkId: String, of folder: Opened, undo: AddLinkUndo?, ended: Bool) async {
        // Failed too: an undo that was cut off has turned the link off first.
        defer { addLinkChanges += 1 }
        do {
            var trashed = 0
            if let undo { trashed = try await vault.undoAddLink(undo, in: folder.node.workspaceId) } else {
                try await vault.stopAddLink(linkId, in: folder.node.workspaceId)
            }
            let what = trashed > 0 ? ". \(AddLinkWords.files(trashed)) moved to the Trash." : ""
            notify((ended ? "Changes undone" : "Link turned off") + what)
        } catch {
            if let words = ErrorWords.say(error, otherwise: "Try again.") {
                notify((ended ? "Couldn’t undo it. " : "Couldn’t turn the link off. ") + words, important: true)
            }
        }
        // As it stands now, done or not: an undo that was cut off has turned the link off first, and may have done part.
        if undo != nil { _ = await sync() }
        await refreshSharing()
    }
}

/*
 * "Turn off this link?", or "Undo what this link did?" for one that is over. What undoing does is counted as it is asked, and
 * until that is there it can't be pressed: files come in meanwhile.
 */
struct TurnOffAddLinkSheet: View {
    @Environment(DriveStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let folder: Opened
    let question: AddLinkQuestion
    let among: [TitledAddLink]
    /* With what is to be undone, or nil to turn it off alone. */
    let off: (AddLinkUndo?) -> Void

    @State private var undo: AddLinkUndo?
    @State private var counted = false
    @State private var error: String?
    @State private var tries = 0

    private var ended: Bool { question.live == nil }

    private var words: String {
        let people = AddLinkPeople(store: store, folder: folder)
        var said: [String] = []
        if let live = question.live {
            said.append("Nobody can add files with \(AddLinkWords.which(live.title, by: people.maker(live.link), AddLinkWords.tellApart(live, among: among))) any more.")
        }
        if let undo {
            let over = ended ? AddLinkWords.ended(undo, by: people.makerEnded(undo.madeById)) : ""
            if !over.isEmpty { said.append(over.prefix(1).uppercased() + over.dropFirst() + ".") }
            said.append(AddLinkWords.undo(undo))
        } else if !counted, error == nil {
            said.append("Checking what it brought.")
        } else if ended, counted {
            said.append("Nothing is left to undo.")
        }
        return said.joined(separator: " ")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Alpine.Space.s4) {
            VStack(alignment: .leading, spacing: Alpine.Space.s2) {
                Text(ended ? "Undo what \(question.number.map { "link \($0)" } ?? "this link") did?" : "Turn off this link?")
                    .font(Theme.Text.title).foregroundStyle(Alpine.ink).accessibilityAddTraits(.isHeader)
                Text(words).font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted).fixedSize(horizontal: false, vertical: true)
                if let error {
                    Text(error).font(Theme.Text.callout).foregroundStyle(Alpine.danger)
                    Button("Try again") { tries += 1 }.font(Theme.Text.callout.weight(.semibold)).foregroundStyle(Alpine.primary)
                }
            }
            VStack(spacing: Alpine.Space.s2) {
                if !ended {
                    Button { end(nil) } label: { Text("Turn off link").frame(maxWidth: .infinity) }.buttonStyle(DangerCapsuleStyle())
                }
                if undo != nil || !counted {
                    let undoing = Button { if let undo { end(undo) } } label: { Text(ended ? "Undo" : "Turn off and undo").frame(maxWidth: .infinity) }.disabled(undo == nil)
                    if ended { undoing.buttonStyle(DangerCapsuleStyle()) } else { undoing.buttonStyle(SecondaryCapsuleStyle()) }
                }
                Button { dismiss() } label: { Text("Cancel").frame(maxWidth: .infinity) }.buttonStyle(SecondaryCapsuleStyle())
            }
        }
        .padding(Alpine.Space.s4).padding(.top, Alpine.Space.s4)
        .frame(maxHeight: .infinity, alignment: .top)
        .background(Alpine.ground)
        .presentationDetents([.medium, .large])
        .task(id: tries) {
            error = nil
            do {
                undo = try await store.vault.addLinks(of: folder).undo.first { $0.linkId == question.linkId }
                counted = true
            } catch {
                if let words = ErrorWords.say(error) { self.error = words }
            }
        }
    }

    private func end(_ undo: AddLinkUndo?) {
        dismiss()
        off(undo)
    }
}

// MARK: Without a share sheet

/*
 * The links of a folder in a family that doesn't let somebody share, or not now: there is no share sheet, and what their
 * links did can still be undone. It makes none and opens nothing to anybody. Everyone sees which there are, since anybody
 * with one adds files here (docs/editable-links-design.md 11); only a link's maker or a manager acts on it.
 */
struct ManageAddLinksRow: View {
    @Environment(DriveStore.self) private var store
    let folder: Opened
    @State private var links: FolderAddLinks?
    @State private var open = false

    var body: some View {
        Group {
            if let links, open || !(links.links.isEmpty && links.ended.isEmpty) {
                let acts = !links.ended.isEmpty || links.links.contains { AddLinkPeople(store: store, folder: folder).mayEnd($0.link) }
                Button(acts ? "Manage links" : "See links") { open = true }.foregroundStyle(Alpine.primary).alpineRow()
            }
        }
        .sheet(isPresented: $open) { ManageAddLinksSheet(folder: folder, links: links ?? FolderAddLinks(), reload: load).environment(store) }
        .task(id: folder.id) { await load() }
    }

    private func load() async {
        guard let offered = try? await store.vault.addLinksOffered(), offered else { return }
        if let read = try? await store.vault.addLinks(of: folder) { links = read }
    }
}

private struct ManageAddLinksSheet: View {
    @Environment(DriveStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let folder: Opened
    let links: FolderAddLinks
    let reload: () async -> Void
    @State private var question: AddLinkQuestion?
    @State private var working: String?

    var body: some View {
        let people = AddLinkPeople(store: store, folder: folder)
        NavigationStack {
            List {
                if links.links.isEmpty && links.ended.isEmpty { Text("No links left.").foregroundStyle(Alpine.inkMuted).alpineRow() }
                ForEach(links.links) { entry in
                    HStack(spacing: Alpine.Space.s3) {
                        Image(systemName: "link").font(.body.weight(.semibold)).foregroundStyle(Alpine.primary)
                        AddLinkWordsView(entry: entry, among: links.links, by: people.maker(entry.link))
                        Spacer(minLength: 0)
                        if working == entry.id { Underway("Turning off") } else if people.mayEnd(entry.link) {
                            Button("Turn off") { question = AddLinkQuestion(linkId: entry.id, live: entry) }
                                .font(Theme.Text.callout.weight(.semibold)).foregroundStyle(Alpine.danger).buttonStyle(.borderless)
                        }
                    }
                    .padding(.vertical, Alpine.Space.s2).alpineRow()
                }
                ForEach(people.ended(links)) { row in
                    EndedAddLinkRow(row: row, working: working == row.id) { question = AddLinkQuestion(linkId: row.id, number: row.number) }.alpineRow()
                }
            }
            .listStyle(.insetGrouped)
            .alpineGrouped()
            .navigationTitle("Links")
            .navigationSubtitle(Text(folder.name))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
            .sheet(item: $question) { asked in
                TurnOffAddLinkSheet(folder: folder, question: asked, among: links.links) { undo in
                    working = asked.linkId
                    Task {
                        await store.endAddLink(asked.linkId, of: folder, undo: undo, ended: asked.live == nil)
                        await reload()
                        if working == asked.linkId { working = nil }
                    }
                }
                .environment(store)
            }
        }
    }
}
