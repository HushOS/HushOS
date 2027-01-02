import HushOSKit
import SwiftUI
import UIKit

/*
 * "Who can open this?" (DESIGN.md, Components; the web's share dialog
 * for the behaviour): a field to add someone first, the people next, the links last.
 * Tapping a person shows what they can do and a labelled red way to stop; stopping and
 * turning a link off ask once and say afterwards what happened. Someone new is added by
 * their email and shared with in one step, with the role chosen beside the field
 * (docs/optional-verification.md 6.3); an account that changed waits for Review, which
 * takes the sheet's place, and what it stopped runs again once Review settled it.
 */
struct ShareItemSheet: View {
    @Environment(DriveStore.self) private var store
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State var item: Opened
    @State private var shares: [ShareView] = []
    @State private var pins: [ContactPin] = []
    @State private var links: [LinkView] = []
    @State private var urls: [String: URL] = [:]
    @State private var loaded = false
    /* What an act said, until the next one; and what the last load said, until one goes through. A load never wipes an act's answer. */
    @State private var error = ""
    @State private var loadError = ""
    @State private var query = ""
    @State private var chosen: ContactPin?
    @State private var role = "viewer"
    @State private var sharing = false
    @State private var person: ShareView?
    @State private var making = false
    /*
     * Links that let people add files (AddLinks.swift). `offered` is nil until the server has said whether it has them: a new
     * link would otherwise be one to view, to somebody who wants to be sent files. A file has none.
     */
    @State private var offered: Bool?
    @State private var offeredFailed = false
    @State private var adding = FolderAddLinks()
    @State private var asksNewLink = false
    @State private var changingLink: TitledAddLink?
    @State private var turningOff: AddLinkQuestion?
    @State private var ending: String?
    /* Review or Check it's Maya, in the sheet's place; the act a changed account stopped, and whether Review settled it. */
    @State private var step: ContactStep?
    @State private var interrupted: Interrupted?
    @State private var settled = false
    /* People on this item whose account changed (2.4): their row says so, and their role waits. */
    @State private var changed: Set<String> = []
    /*
     * Remove location and camera details (docs/editing-design.md, "As built: cleaned share copies"):
     * a new file beside the original by default, or the original replaced once confirmed.
     */
    @State private var clean = false
    @State private var cleanMode: ImageClean.Mode = .copy
    /*
     * The original, replaced for a share a changed account stopped: what the next share or link from here goes to, held to
     * that version, until one is made or the option is touched.
     */
    @State private var held: ImageClean.Replaced?
    @State private var cleaning = false
    /* The version at which the server said every version of the item is this person's to delete. */
    @State private var allTheirs: String?
    /* The share or link waiting for "Replace and delete the original?", and who could already have the photo, read as it was asked. */
    @State private var replacing: ReplaceAct?
    @State private var audience: FamilyWhoCanOpen.Reach?
    /* The photo's changes as they were for that question, which its answer is held to; nil: nothing can be replaced. */
    @State private var askedAt: Int?
    /* Reading who could already have it: nothing is replaced until it is in. */
    @State private var checkingWho = false
    /*
     * The share or link under way, one at a time, whole. Closing the sheet cancels one that cleans at whatever step it is (a
     * contact looked up, the clean, the deleting), and nothing goes on after; a share or link whose request went out is
     * made or not as the server says (ImageClean.Cleaned.granting), and what that leaves to say is said as a notice. One of
     * the item as it is, once pressed, goes ahead as it always has (`workCleans`).
     */
    @State private var work: Task<Void, Never>?
    @State private var workCleans = false
    @State private var closed = Closed()

    /* Whether the sheet was closed, as its work still running asks it. */
    @MainActor final class Closed { var now = false }

    private static let said = "said"
    private var said: String { error.isEmpty ? loadError : error }

    /*
     * It goes on with the account Review was about, whoever the address belongs to by then: by the pin, or with nobody
     * pinned, only while it is `account`'s. `replaced`: its original, already replaced for it.
     */
    enum Interrupted: Equatable {
        case share(ContactPin, role: String, choice: CleanChoice, replaced: ImageClean.Replaced?)
        case new(email: String, account: String, role: String, choice: CleanChoice)
    }

    /* Remove location and camera details as it stood when Share or New link was pressed: frozen then. */
    typealias CleanChoice = ImageClean.Choice

    /* One share or link at a time: every way in waits for the one under way. */
    private var busy: Bool { sharing || making || cleaning || checkingWho }
    private var choiceNow: CleanChoice {
        ImageClean.choice(item, on: clean, mode: cleanMode, mayReplace: mayReplaceHere)
    }

    enum ReplaceAct: Equatable, Identifiable {
        case share(ContactPin, role: String)
        case new(email: String, role: String, account: String?)
        case link
        var id: String {
            switch self {
            case .share(let pin, _): "share-\(pin.userId)"
            case .new(let email, _, _): "new-\(email)"
            case .link: "link"
            }
        }
    }

    /*
     * Offered where a copy can land beside the item (a family folder: only while it takes one). Shown for as long as it is
     * on, whatever becomes of the file or its folder, so it can be turned off (`cleanSection`).
     */
    private var plan: ImageClean.Plan? { clean || store.capabilities(of: item).editTools ? ImageClean.plan(item) : nil }

    /*
     * Replace and delete the original: a format kept as it is, where this device may change the file and its versions now, and
     * in a family folder once the server says every version is this person's to delete.
     */
    private func mayReplace(_ plan: ImageClean.Plan?) -> Bool { plan?.replaceable == true && mayReplaceHere }
    private var mayReplaceHere: Bool { store.capabilities(of: item).replaceOriginal && (!store.isFamily(item) || allTheirs == version) }
    private var version: String? { item.node.currentVersion?.id }

    private func checkVersions() async {
        guard clean, store.isFamily(item), let version, allTheirs != version else { return }
        guard let listed = try? await store.vault.versions(of: item.ref), ImageClean.mayReplaceOriginal(listed) else { return }
        allTheirs = version
    }

    private var sharedIds: Set<String> { Set(shares.map(\.grantee.id)) }

    private var matches: [ContactPin] {
        let needle = query.trimmingCharacters(in: .whitespaces)
        return pins.filter { !sharedIds.contains($0.userId) }
            .filter { needle.isEmpty || "\($0.name) \($0.email)".localizedCaseInsensitiveContains(needle) }
            .sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
    }

    private var typedEmail: String? {
        let typed = query.trimmingCharacters(in: .whitespaces)
        guard typed.contains("@"), typed.contains("."), !pins.contains(where: { $0.email.caseInsensitiveCompare(typed) == .orderedSame }) else { return nil }
        return typed
    }

    /* People who reach this item through a folder above it, as the share index knows them. */
    private var inherited: [(grantee: ShareView.Grantee, folder: Opened)] {
        var found: [(ShareView.Grantee, Opened)] = []
        var cursor = item.node.parentId
        var steps = 0
        while let id = cursor, steps < 64 {
            if let entry = store.sharing[id], let folder = store.known(id) {
                for grantee in entry.people where !found.contains(where: { $0.0.id == grantee.id }) && !sharedIds.contains(grantee.id) {
                    found.append((grantee, folder))
                }
            }
            cursor = store.known(id)?.node.parentId
            steps += 1
        }
        return found
    }

    /* The nearest folder above with a link: its link opens this item too. */
    private var linkedAbove: Opened? {
        var cursor = item.node.parentId
        var steps = 0
        while let id = cursor, steps < 64 {
            if let entry = store.sharing[id], entry.links > 0, let folder = store.known(id) { return folder }
            cursor = store.known(id)?.node.parentId
            steps += 1
        }
        return nil
    }

    var body: some View {
        NavigationStack {
            // What a share or link came to is said at the top, and New link is at the bottom.
            ScrollViewReader { top in List {
                if !said.isEmpty {
                    Text(said).font(Theme.Text.callout).foregroundStyle(Alpine.danger).alpineRow().id(Self.said)
                }
                // In a family folder: the family sees who shares what (docs/family-sharing-design.md 5).
                if store.isFamily(item) {
                    Text(FamilySharingWords.familySees).font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted).alpineRow()
                }
                if clean || plan != nil { cleanSection(plan) }
                // The field and the role over the matches' card, or the chosen person's card over the role: never as bare
                // rows inside the card, whose corners the list would round onto them (cutting the field's ends, squaring the card's).
                if chosen != nil {
                    Section { addPeople } footer: { roleLine.bareHeader() }
                } else {
                    Section { addPeople } header: {
                        VStack(spacing: Alpine.Space.s1) { addField; roleLine }.padding(.bottom, Alpine.Space.s2).bareHeader()
                    }
                }
                if let chosen {
                    BareSection {
                        Button { share(with: chosen, choice: choiceNow) } label: { Text(sharing ? "Sharing…" : "Share").frame(maxWidth: .infinity) }
                            .buttonStyle(PrimaryCapsuleStyle()).disabled(busy)
                    }
                }
                Section {
                    HStack(spacing: Alpine.Space.s3) {
                        PersonAvatar(name: model.user?.name ?? "You", seed: model.user?.id ?? "")
                        VStack(alignment: .leading, spacing: 2) {
                            Text(model.user.map { $0.name.isEmpty ? "You" : "\($0.name) (you)" } ?? "You").foregroundStyle(Alpine.ink).lineLimit(1)
                            if let email = model.user?.email, !email.isEmpty { Text(email).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted).lineLimit(1) }
                        }
                        Spacer()
                        Text(store.isFamily(item) ? "Family member" : "Owner").font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted)
                    }
                    .frame(minHeight: Theme.row).itemRow()
                    // A family's item is the family's: everyone in it opens it, and whoever shares it is one of them, not its owner.
                    if let family = store.familyName(of: item) {
                        HStack(spacing: Alpine.Space.s3) {
                            PersonAvatar(name: family, seed: store.familyAreaGroups[item.node.workspaceId.lowercased()] ?? family)
                            Text("Everyone in \(family)").foregroundStyle(Alpine.ink).lineLimit(1)
                            Spacer()
                            Text("Family").font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted)
                        }
                        .frame(minHeight: Theme.row).itemRow()
                    }
                    ForEach(inherited, id: \.grantee.id) { entry in
                        HStack(spacing: Alpine.Space.s3) {
                            PersonAvatar(name: entry.grantee.name, seed: entry.grantee.id)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(entry.grantee.name.isEmpty ? entry.grantee.email : entry.grantee.name).foregroundStyle(Alpine.ink).lineLimit(1)
                                Text("From the folder “\(entry.folder.name)”").font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted).lineLimit(1)
                            }
                        }
                        .frame(minHeight: Theme.row).itemRow()
                    }
                    // A link on a folder above opens this too: said here, and a tap shows that folder's sharing.
                    if let folder = linkedAbove {
                        Button { retarget(to: folder) } label: {
                            HStack(spacing: Alpine.Space.s3) {
                                Image(systemName: "link").font(.system(size: 15, weight: .semibold)).foregroundStyle(Alpine.primary)
                                    .frame(width: Theme.mark, height: Theme.mark).background(Alpine.tint, in: Circle())
                                VStack(alignment: .leading, spacing: 2) {
                                    Text("Anyone with the link").foregroundStyle(Alpine.ink)
                                    Text("From the folder “\(folder.name)”: its link opens everything inside").font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted)
                                }
                                Spacer(minLength: 0)
                                Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(Alpine.inkMuted)
                            }
                            .frame(minHeight: Theme.row).contentShape(Rectangle())
                        }
                        .buttonStyle(.plain).itemRow()
                        .accessibilityHint("Shows who can open “\(folder.name)”")
                    }
                    ForEach(shares) { share in
                        let change = changed.contains(share.grantee.id.lowercased())
                        // Always their sheet: Stop sharing never waits on Review (only a new role does), as on the web.
                        Button { person = share } label: {
                            HStack(spacing: Alpine.Space.s3) {
                                PersonAvatar(name: share.grantee.name, seed: share.grantee.id)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(share.grantee.name.isEmpty ? share.grantee.email : share.grantee.name).foregroundStyle(Alpine.ink).lineLimit(1)
                                    if change {
                                        // Their account changed (6.3): said on the row in Contacts' words (the name is the row's title),
                                        // and their role waits for Review. One line; "· Review" never starts a line of its own.
                                        HStack(spacing: 0) {
                                            Text("Account changed").lineLimit(1).truncationMode(.tail)
                                            Text(" · ") + Text("Review").foregroundStyle(Alpine.primary).fontWeight(.semibold)
                                        }
                                        .font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted)
                                        .lineLimit(1)
                                    } else {
                                        Text(share.grantee.email).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted).lineLimit(1)
                                    }
                                }
                                Spacer(minLength: 0)
                                if store.keyChanges.ending.contains(share.id) { Underway("Stopping") } else {
                                    Text(share.role == "editor" ? "Can edit" : "Can view").font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted)
                                }
                                Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(Alpine.inkMuted)
                            }
                            .frame(minHeight: Theme.row).contentShape(Rectangle())
                        }
                        .buttonStyle(.plain).itemRow()
                    }
                } header: {
                    sectionTitle("People")
                }
                Section {
                    let people = AddLinkPeople(store: store, folder: item)
                    let over = people.ended(adding)
                    if offeredFailed {
                        VStack(alignment: .leading, spacing: Alpine.Space.s1) {
                            Text("Couldn’t check which links this folder can have.").font(Theme.Text.callout).foregroundStyle(Alpine.danger)
                            Button("Try again") { Task { await load(people: false) } }
                                .font(Theme.Text.callout.weight(.semibold)).foregroundStyle(Alpine.primary).buttonStyle(.borderless)
                        }
                        .padding(.vertical, Alpine.Space.s2).alpineRow()
                    }
                    if loaded && links.isEmpty && adding.links.isEmpty && over.isEmpty {
                        // On the first line's baseline at the text's size, as the sign-in banner's icon.
                        HStack(alignment: .firstTextBaseline, spacing: Alpine.Space.s3) {
                            Image(systemName: "link").font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted)
                            Text(linkedAbove != nil ? "No links of its own." : offered == true ? "No links yet." : "No links yet. Anyone with a link can view “\(item.name)”.")
                                .font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted)
                        }
                        .padding(.vertical, Alpine.Space.s2).alpineRow()
                    }
                    ForEach(links) { link in
                        LinkCard(item: item, link: link, url: urls[link.id]) { await load(people: false) }
                            .alpineRow()
                    }
                    ForEach(adding.links) { entry in
                        AddLinkCard(folder: item, entry: entry, among: adding.links, url: urls[entry.id], working: ending == entry.id,
                                    change: { changingLink = entry }, turnOff: { turningOff = AddLinkQuestion(linkId: entry.id, live: entry) })
                            .alpineRow()
                    }
                    ForEach(over) { row in
                        EndedAddLinkRow(row: row, working: ending == row.id) { turningOff = AddLinkQuestion(linkId: row.id, number: row.number) }.alpineRow()
                    }
                } header: {
                    HStack {
                        sectionTitle("Links")
                        Spacer()
                        Button { if offered == true { asksNewLink = true } else { newLink(choice: choiceNow) } } label: { Label(making ? "Making…" : "New link", systemImage: "link.badge.plus") }
                            .font(Theme.Text.callout.weight(.semibold)).foregroundStyle(Alpine.primary)
                            .disabled(busy || !loaded || offered == nil)
                            .textCase(nil)
                    }
                }
            }
            .onChange(of: said) { _, now in
                if !now.isEmpty { Task { withAnimation { top.scrollTo(Self.said, anchor: .top) } } }
            }
            .listStyle(.insetGrouped)
            .alpineGrouped()
            .environment(\.defaultMinListRowHeight, 1)
            .navigationTitle("Who can open this?")
            .navigationSubtitle(Text(item.name))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
            .contactSteps($step, store: store) { settled = true }
            .onChange(of: step) { _, now in if now == nil { flowDone() } }
            .task { await load() }
            .task(id: "\(clean) \(version ?? "")") { await checkVersions() }
            .alert(replacing.map { _ in "Replace “\(item.name)” and delete the original?" } ?? "",
                   isPresented: Binding(get: { replacing != nil }, set: { if !$0 { replacing = nil } }), presenting: replacing) { act in
                Button("Cancel", role: .cancel) { replacing = nil }
                Button("Replace and delete", role: .destructive) {
                    replacing = nil
                    switch act {
                    case .share(let pin, let role): self.role = role; share(with: pin, choice: .replace, confirmed: true)
                    case .new(let email, let role, let account): self.role = role; shareWithNew(email, choice: .replace, confirmed: true, account: account)
                    case .link: newLink(choice: .replace, confirmed: true)
                    }
                }
                .disabled(askedAt == nil)
                if askedAt == nil { Button("Try again") { replacing = nil; askReplace(act) } }
            } message: { _ in
                Text(replaceMessage)
            }
            // Closing the sheet stops a cleaning share or link on its way, unless its request went out: a copy it made is
            // deleted, nothing is deleted or granted after.
            .onAppear { closed.now = false }
            .onDisappear {
                closed.now = true
                if workCleans { work?.cancel() }
            }
            }
            // On the reader, not the list in it: there iOS 27 closes a sheet, with what was typed, as the theme, text size or rotation changes.
            .sheet(item: $person) { share in
                PersonAccessSheet(item: item, share: share, pin: pins.first { $0.userId.lowercased() == share.grantee.id.lowercased() },
                                  changed: changed.contains(share.grantee.id.lowercased()),
                                  settledChange: { changed.remove(share.grantee.id.lowercased()) }) { await load(people: false) }
                    .environment(store)
            }
            .sheet(item: $changingLink) { entry in
                AddLinkOptionsSheet(folder: item, opened: entry, turnOff: {
                    changingLink = nil
                    turningOff = AddLinkQuestion(linkId: entry.id, live: entry)
                }) { await load(people: false) }
                .environment(store)
            }
            .sheet(isPresented: $asksNewLink) {
                NewLinkSheet(folder: item, view: { password, expiresAt in newLink(choice: choiceNow, password: password, expiresAt: expiresAt) }) { link, url in
                    urls[link.id] = url
                    await load(people: false)
                }
                .environment(store)
            }
            .sheet(item: $turningOff) { asked in
                TurnOffAddLinkSheet(folder: item, question: asked, among: adding.links) { undo in
                    ending = asked.linkId
                    let folder = item
                    Task {
                        await store.endAddLink(asked.linkId, of: folder, undo: undo, ended: asked.live == nil)
                        await load(people: false)
                        if ending == asked.linkId { ending = nil }
                    }
                }
                .environment(store)
            }
        }
        .presentationDetents([.large])
    }

    /* Remove location and camera details, and, where the format is kept, how. */
    @ViewBuilder private func cleanSection(_ plan: ImageClean.Plan?) -> some View {
        Section {
            Toggle("Remove location and camera details", isOn: $clean)
                .onChange(of: clean) { if clean { held = nil } }
                .tint(Alpine.primaryFill).foregroundStyle(Alpine.ink).disabled(busy)
                .frame(minHeight: Theme.control).alpineRow()
            if clean && mayReplace(plan) {
                Picker("How to share it without them", selection: $cleanMode) {
                    Text("Save as a new file").tag(ImageClean.Mode.copy)
                    Text("Replace and delete the original").tag(ImageClean.Mode.replace)
                }
                .pickerStyle(.inline).labelsHidden().disabled(busy)
                .tint(Alpine.primary)
            }
            if clean, let plan, !mayReplace(plan) || cleanMode == .copy {
                Text("You share a copy, “\(ImageClean.cleanedName(item.name, format: plan.format))”, saved beside the original.")
                    .font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted).alpineRow()
            }
            if cleaning || checkingWho {
                HStack(spacing: Alpine.Space.s2) {
                    ProgressView()
                    Text(checkingWho ? ImageClean.checkingWho : "Removing location and camera details").font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted)
                }
                .alpineRow()
            }
        }
    }

    /* What "Replace and delete the original?" says is lost, and who could already have opened or kept it (`askReplace`). */
    private var replaceMessage: String {
        let who = audience.map(ImageClean.whoHadIt) ?? ImageClean.couldNotCheck
        let lost = "The original and its earlier versions are deleted for good."
        let said = who.isEmpty ? lost : "\(lost) \(who)"
        return askedAt == nil ? "\(said)\n\n\(ImageClean.uncounted)" : said
    }

    /*
     * Asks before the original is replaced and deleted, once the photo and the family are checked and who could already
     * have it is read: the folders above it and every grant on the way as they are now, not as they were when the sheet
     * opened. Nothing is replaced until then.
     */
    private func askReplace(_ act: ReplaceAct) {
        checkingWho = true
        error = ""
        let source = item
        workCleans = true
        work = Task {
            do {
                let (now, changes) = try await ImageClean.asks(vault: store.vault, item: source)
                let reach = await store.vault.reachNow(now, family: store.familyName(of: now))
                try Task.checkCancellation()
                item = now
                audience = reach
                askedAt = changes
                replacing = act
            } catch {
                say(error)
            }
            checkingWho = false
        }
    }

    /* Why an act stopped, in the sheet, or as a notice once it is closed. The sheet goes on from the file as it is now. */
    private func say(_ error: any Error, after opening: String = "") {
        if let changed = error as? ImageClean.Changed, changed.now.id == item.id { item = changed.now }
        guard let words = ErrorWords.say(error, otherwise: opening.isEmpty ? ErrorWords.generic : "Try again.") else { return }
        // Said as they are: one tells what to do first, the other that it may have been shared after all.
        let text = error is ImageClean.Changed || error is ImageClean.MaybeShared ? words : opening + words
        if closed.now { store.notify(text, important: true) } else { self.error = text }
    }

    /*
     * What a share or a new link goes to: `source` (the item as it was when the act was pressed), or as `choice` says its
     * cleaned copy or the original replaced, on top of the version the sheet had then (ImageClean.act). `before` looks up who
     * it is for; `grant` runs with the cleaned version, which the server holds the grant to. A family folder's share made but
     * not on its list is made: what it went to is handed back with what to say. `replaced`: as ImageClean.act's.
     */
    private func onTarget<Checked: Sendable>(_ source: Opened, _ choice: CleanChoice, replaced: ImageClean.Replaced? = nil, before: () async throws -> Checked,
                                   _ grant: (Checked, Opened, String?) async throws -> Void) async throws
        -> (item: Opened, checked: Checked, unlisted: FamilySharesUnlisted?) {
        try Task.checkCancellation()
        guard let mode = choice.mode else {
            let checked = try await before()
            try Task.checkCancellation()
            do {
                try await grant(checked, source, nil)
                return (source, checked, nil)
            } catch let unlisted as FamilySharesUnlisted {
                return (source, checked, unlisted)
            }
        }
        let made = try await ImageClean.act(vault: store.vault, item: source, mode: mode, asked: askedAt, replaced: replaced, cleaning: { cleaning = $0 }, before: before) { checked, target, version in
            try await grant(checked, target, version)
        }
        // Done once: the next share from this sheet is of the item as it is now, unless asked again.
        held = nil
        clean = false
        cleanMode = .copy
        if let parent = source.node.parentId { await store.refresh(folder: parent) }
        return made
    }

    /* The sheet goes on as the copy's: its people and links are what was just made. */
    private func becomeCopy(_ copy: Opened) {
        guard copy.id != item.id else {
            // The original replaced, or opened again under another key: the next act names it as it is now.
            if copy.node.currentVersion?.id != item.node.currentVersion?.id || copy.node.keyEpoch > item.node.keyEpoch { item = copy }
            return
        }
        item = copy
        held = nil
        clean = false
        cleanMode = .copy
        shares = []
        links = []
        (adding, offered) = (FolderAddLinks(), false)
        chosen = nil
    }

    private func sectionTitle(_ text: String) -> some View {
        Text(text).font(Theme.Text.title).foregroundStyle(Alpine.ink).textCase(nil).padding(.leading, -Alpine.Space.s1)
    }

    /* Type a name or an email; pick a contact, or add someone new by their email. The card's rows: the chosen person, or the matches. */
    @ViewBuilder private var addPeople: some View {
        if let chosen {
            HStack(spacing: Alpine.Space.s3) {
                PersonAvatar(name: chosen.name, seed: chosen.userId)
                VStack(alignment: .leading, spacing: 2) {
                    Text(chosen.name.isEmpty ? chosen.email : chosen.name).foregroundStyle(Alpine.ink).lineLimit(1)
                    Text(chosen.email).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted).lineLimit(1)
                }
                Spacer(minLength: 0)
                Button { self.chosen = nil } label: { Image(systemName: "xmark").foregroundStyle(Alpine.inkMuted).frame(width: 32, height: 32) }
                    .buttonStyle(.plain).accessibilityLabel("Choose someone else")
            }
            .frame(minHeight: Theme.row).itemRow()
        } else if !query.trimmingCharacters(in: .whitespaces).isEmpty || pins.isEmpty {
            // Someone not in Contacts by their full email: the list's first row, added and shared with in one step (6.3).
            if let typedEmail {
                Button { shareWithNew(typedEmail, choice: choiceNow) } label: {
                    HStack(spacing: Alpine.Space.s3) {
                        Image(systemName: "person.badge.plus").font(.system(size: 14, weight: .semibold)).foregroundStyle(Alpine.primary)
                            .frame(width: 32, height: 32).background(Alpine.tint, in: Circle())
                        Text(sharing ? "Sharing…" : "Share with \(typedEmail)").foregroundStyle(Alpine.ink).lineLimit(1)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain).disabled(busy).alpineRow()
            }
            ForEach(matches.prefix(6)) { pin in
                Button { chosen = pin; query = "" } label: {
                    HStack(spacing: Alpine.Space.s3) {
                        PersonAvatar(name: pin.name, seed: pin.userId, size: 32)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(pin.name.isEmpty ? pin.email : pin.name).foregroundStyle(Alpine.ink)
                            Text(pin.email).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted)
                        }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain).alpineRow()
            }
            if typedEmail == nil && matches.isEmpty {
                Text(pins.isEmpty ? "Type their email to share with someone new." : "Nobody by that name yet. Type their full email.")
                    .font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted).alpineRow()
            }
        }
    }

    /* The field over the card, until someone is chosen. */
    private var addField: some View {
        HStack(spacing: Alpine.Space.s2) {
            Image(systemName: "person.badge.plus").foregroundStyle(Alpine.inkMuted).accessibilityHidden(true)
            TextField("Add a name or email", text: $query)
                .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.emailAddress)
                .font(.body).foregroundStyle(Alpine.ink)
                .onSubmit { if let typedEmail { shareWithNew(typedEmail, choice: choiceNow) } else if matches.count == 1 { chosen = matches[0] } }
        }
        .padding(.horizontal, Alpine.Space.s4).frame(minHeight: Theme.control)
        .background(Alpine.surface, in: Capsule())
        // A field keeps a visible edge: faint normally, solid in high contrast.
        .overlay(Capsule().strokeBorder(Alpine.field.opacity(0.35), lineWidth: 1))
        .highContrastEdge(Capsule())
    }

    /*
     * What they can do, chosen before anything is shared (6.3): on a phone a line of its own under
     * the field, so "Add a name or email" is never cut off.
     */
    private var roleLine: some View {
        HStack {
            Text("What they can do").foregroundStyle(Alpine.inkMuted)
            Spacer()
            // A menu holding the picker rather than a menu picker: over a card (not in a row) a menu picker pads itself
            // in from the edge, and the choice would stop short of the field's end above it.
            Menu {
                Picker("What they can do", selection: $role) {
                    Text("Can view").tag("viewer")
                    Text("Can edit").tag("editor")
                }
            } label: {
                HStack(spacing: Alpine.Space.s1) {
                    Text(role == "editor" ? "Can edit" : "Can view")
                    Image(systemName: "chevron.up.chevron.down").font(.footnote.weight(.semibold))
                }
                .foregroundStyle(Alpine.primary)
            }
            .accessibilityLabel("What they can do")
            .accessibilityValue(role == "editor" ? "Can edit" : "Can view")
        }
        .font(Theme.Text.callout)
    }

    /* Review settled the change: what it stopped runs again, with the keys looked up afresh. */
    private func flowDone() {
        let act = settled ? interrupted : nil
        settled = false
        interrupted = nil
        Task { await load() }
        switch act {
        case .share(let pin, let role, let choice, let replaced)?: self.role = role; share(with: pin, choice: choice, replaced: replaced)
        case .new(let email, let account, let role, let choice)?: self.role = role; shareWithNew(email, choice: choice, account: account)
        case nil: break
        }
    }

    /* The same sheet, for the folder whose link or people reach this item. Not under a share or link on its way, whose Review comes back to this one. */
    private func retarget(to folder: Opened) {
        guard !busy else { return }
        item = folder
        shares = []
        links = []
        (adding, offered) = (FolderAddLinks(), nil)
        urls = [:]
        loaded = false
        chosen = nil
        (error, loadError) = ("", "")
        // The photo's option, not the folder's.
        held = nil
        clean = false
        cleanMode = .copy
        Task { await load() }
    }

    /* `people`: look the people on it up again (opening, Review); a reload after this sheet's own share or role change doesn't. */
    private func load(people: Bool = true) async {
        do {
            // Not `store.reload`: forgetting the item drops it from the catalogue until the next build.
            shares = try await store.vault.shares(of: item)
            pins = try await store.vault.contacts()
            if people {
                // Met here too (2.4): who on this item has an account that changed, from the keys served now (kept a
                // minute by the vault, a few at a time). A lookup that fails is said, never read as "nothing changed".
                let onIt = shares.compactMap { share in pins.first { $0.userId.lowercased() == share.grantee.id.lowercased() } }
                let (moved, failure) = await Self.changedPeople(onIt, vault: store.vault)
                changed = moved
                if let failure { throw failure }
            }
            links = try await store.vault.links(for: item).sorted { $0.createdAt < $1.createdAt }
            var found: [String: URL] = [:]
            for link in links { if let url = try? await store.vault.linkURL(link, for: item) { found[link.id] = url } }
            // Those of the links to view stand whatever becomes of the others.
            urls.merge(found) { _, read in read }
            offered = await adds()
            adding = offered == true ? try await store.vault.addLinks(of: item) : FolderAddLinks()
            for entry in adding.links where entry.link.maker != nil {
                if let url = try? await store.vault.addLinkURL(entry.link, in: item.node.workspaceId) { found[entry.id] = url }
            }
            urls = found
            loadError = ""
        } catch {
            if let words = ErrorWords.say(error) { loadError = words }
        }
        loaded = true
        await store.refreshSharing()
        if store.isFamily(item) { await store.loadFamilyGrants(item.node.workspaceId) }
    }

    /* Whether this folder can have links that let people add files; nil when the server didn't say, which is said. */
    private func adds() async -> Bool? {
        offeredFailed = false
        guard item.isFolder else { return false }
        do { return try await store.vault.addLinksOffered() } catch {
            if !ErrorWords.isCancellation(error) { offeredFailed = true }
            return offered
        }
    }

    /* Which of `pins` have an account that changed, three lookups at a time; the first failure, if any. */
    private static func changedPeople(_ pins: [ContactPin], vault: Vault) async -> (Set<String>, Error?) {
        var moved: Set<String> = []
        var failure: Error?
        await withTaskGroup(of: (String, Result<Bool, Error>).self) { group in
            var queue = pins[...]
            func start(_ pin: ContactPin) {
                group.addTask {
                    do { return (pin.userId.lowercased(), .success(try await vault.shareeChanged(pin))) } catch { return (pin.userId.lowercased(), .failure(error)) }
                }
            }
            for _ in 0..<3 { if let pin = queue.popFirst() { start(pin) } }
            for await (id, result) in group {
                switch result {
                case .success(true): moved.insert(id)
                case .success(false): break
                case .failure(let error): failure = failure ?? error
                }
                if let pin = queue.popFirst() { start(pin) }
            }
        }
        return (moved, failure)
    }

    /* A share that met a changed account waits for Review, in the sheet's place, and runs again once it settled, with the choice it was pressed with. */
    private func waits(_ error: any Error, _ act: (AccountChange, ImageClean.Replaced?) -> Interrupted) -> Bool {
        // The sheet closed meanwhile: there is no Review to open, so all of it is said.
        guard !closed.now, let (change, copy, replaced) = ImageClean.changedAccount(error) else { return false }
        interrupted = act(change, replaced)
        if let replaced {
            becomeCopy(replaced.item)
            // Cleaned already: pressed again without Review, the sheet shares what it made.
            held = replaced
            (clean, cleanMode) = (false, .copy)
        }
        step = .changed(change)
        // The sheet's own line goes with the load after Review.
        if let copy { store.notify(copy, important: true) }
        return true
    }

    private func share(with pin: ContactPin, choice: CleanChoice, confirmed: Bool = false, replaced: ImageClean.Replaced? = nil) {
        guard !busy else { return }
        if replaced == nil, choice == .off, let held { return share(with: pin, choice: .replace, replaced: held) }
        if choice == .replace && !confirmed && replaced == nil { return askReplace(.share(pin, role: role)) }
        sharing = true
        error = ""
        let role = role
        let source = item
        let typed = query
        workCleans = choice != .off
        work = Task {
            do {
                var trustMoved = false
                var unrecorded: String?
                // Who it is for is checked before anything is cleaned or replaced: a changed account stops it before anything changes.
                let (target, _, unlisted) = try await onTarget(source, choice, replaced: replaced, before: { try await store.vault.checkGrantee(pin, for: source) }) { checked, target, version in
                    // Shared though its note failed: what it went to is kept, and the failure is said after.
                    (trustMoved, unrecorded) = try await store.vault.shareSaying(target, to: checked, role: role, expectedVersionId: version)
                }
                // A check moved trust (a legacy pin made first-seen, a succession followed): judged again.
                if trustMoved || unlisted?.trustChanged == true { Task { await store.refreshSigners(); await store.refreshMounts() } }
                if let unlisted {
                    // Shared, but not on the family's list: said, and the sheet shows the share.
                    store.notify(unlisted.localizedDescription, important: true)
                } else {
                    store.notify("\(pin.name.isEmpty ? pin.email : pin.name) \(role == "editor" ? "can edit" : "can view") “\(target.name)” now")
                }
                becomeCopy(target)
                chosen = nil
                if query == typed { query = "" }
                self.role = "viewer"
                // A notice: the sheet's own line goes with the reload below, and the sheet may be closed.
                if let unrecorded { store.notify(unrecorded, important: true) }
                // This sheet's own share: the person was just checked by it, so nobody is looked up again.
                await load(people: false)
            } catch {
                if !waits(error, { _, made in .share(pin, role: role, choice: choice, replaced: made ?? replaced) }) { say(error) }
            }
            sharing = false
        }
    }

    /* Someone new by their email (6.3): added as Add someone adds them, and shared with, in one step. `account`: whose address it has to be, after Review. */
    private func shareWithNew(_ email: String, choice pressed: CleanChoice, confirmed: Bool = false, account: String? = nil) {
        guard !busy else { return }
        let replaced = pressed == .off ? held : nil
        let choice = replaced == nil ? pressed : .replace
        if pressed == .replace && !confirmed { return askReplace(.new(email: email, role: role, account: account)) }
        sharing = true
        error = ""
        let role = role
        let source = item
        let typed = query
        workCleans = choice != .off
        work = Task {
            var known: ContactPin?
            do {
                var trustMoved = false
                var unrecorded: String?
                // The file as the check of the family left it to be shared.
                var opened: Opened?
                let (kept, (pin, _), unlisted) = try await onTarget(source, choice, replaced: replaced, before: { () async throws -> (ContactPin, CheckedGrantee) in
                    // Nobody is added for a share the family's setting doesn't allow. A photo cleaned for it has just asked.
                    if choice == .off { opened = try await store.vault.openedToShareNow(source) }
                    // The sheet closed meanwhile: nobody is added, of a share that isn't a cleaning one either.
                    if closed.now { throw CancellationError() }
                    let pin: ContactPin
                    switch try await store.vault.addContact(email: email, account: account) {
                    case .added(let added):
                        pin = added
                        Task { await store.refreshSigners() }
                    case .already(let known, let moved):
                        if moved { Task { await store.refreshSigners() } }
                        pin = known
                    case .changed(let change):
                        throw AccountChangedError(change: change)
                    }
                    known = pin
                    try Task.checkCancellation()
                    return (pin, try await store.vault.checkGrantee(pin, for: opened ?? source))
                }) { person, target, version in
                    let checked = person.1
                    (trustMoved, unrecorded) = try await store.vault.shareSaying(opened ?? target, to: checked, role: role, expectedVersionId: version)
                }
                // A check moved trust (a legacy pin made first-seen, a succession followed): judged again.
                if trustMoved || unlisted?.trustChanged == true { Task { await store.refreshSigners(); await store.refreshMounts() } }
                store.notify(unlisted?.localizedDescription ?? "Shared with \(pin.firstName)", important: unlisted != nil)
                becomeCopy(opened ?? kept)
                if query == typed { query = "" }
                self.role = "viewer"
                // A notice: the sheet's own line goes with the reload below, and the sheet may be closed.
                if let unrecorded { store.notify(unrecorded, important: true) }
                // This sheet's own share: the person was just checked by it, so nobody is looked up again.
                await load(people: false)
            } catch {
                if !waits(error, { change, made in
                    known.map { .share($0, role: role, choice: choice, replaced: made ?? replaced) } ?? .new(email: email, account: change.contactId, role: role, choice: pressed)
                }) { say(error) }
            }
            sharing = false
        }
    }

    /* A link to view: with no password and no end date unless they were asked for (NewLinkSheet); Password and end date change it after. */
    private func newLink(choice: CleanChoice, confirmed: Bool = false, password: String? = nil, expiresAt: Date? = nil) {
        guard !busy else { return }
        if choice == .replace && !confirmed { return askReplace(.link) }
        making = true
        error = ""
        let source = item
        let replaced = choice == .off ? held : nil
        workCleans = choice != .off || replaced != nil
        work = Task {
            do {
                var made: (link: LinkView, url: URL)?
                var unrecorded: String?
                // Before anything is cleaned or replaced, as a person is checked for a share.
                let (target, _, unlisted) = try await onTarget(source, replaced == nil ? choice : .replace, replaced: replaced, before: { try await store.vault.requireMayShare(source) }) { _, target, version in
                    do {
                        made = try await store.vault.createLink(for: target, password: password, expiresAt: expiresAt, expectedVersionId: version)
                    } catch let link as GrantUnrecorded<MadeLink> {
                        // Made: kept, with its address, and the failure said after.
                        made = (link.granted.link, link.granted.url)
                        unrecorded = link.errorDescription
                    }
                }
                becomeCopy(target)
                if let made { urls[made.link.id] = made.url }
                // A notice: the sheet's own line goes with the reload below, and the sheet may be closed.
                if let unrecorded { store.notify(unrecorded, important: true) }
                // Made, but not put on the family's list: said, and shown.
                if let unlisted { store.notify(unlisted.localizedDescription, important: true) }
                await load()
            } catch {
                say(error, after: "Couldn’t make a link. ")
            }
            making = false
        }
    }
}

/* "today", "yesterday", "14 Aug": when something was shared or a link made, mid-sentence. */
private func sharedOn(_ iso: String) -> String? {
    changedLabel(parseDate(iso), time: false).map { $0.prefix(1).lowercased() + $0.dropFirst() }
}

/* "Opened 3 times · ends 12 October · password", or "Not opened yet". */
func describeLink(_ link: LinkView) -> String {
    [
        link.useCount == 0 ? "Not opened yet" : "Opened \(link.useCount == 1 ? "once" : "\(link.useCount) times")",
        parseDate(link.expiresAt).map { "ends " + $0.formatted(.dateTime.day().month(.wide).locale(.dayMonth)) },
        link.hasPassword ? "password" : nil,
    ].compactMap { $0 }.joined(separator: " · ")
}

/* Something asked for that waits for its answer, in place of what asks for it. */
struct Underway: View {
    let words: String
    init(_ words: String) { self.words = words }

    var body: some View {
        HStack(spacing: Alpine.Space.s2) {
            ProgressView().controlSize(.small)
            Text(words).font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted)
        }
        .accessibilityElement(children: .combine)
    }
}

/* One link: what it does, how it has been used, Copy link, and the rest in a menu. */
private struct LinkCard: View {
    @Environment(DriveStore.self) private var store
    let item: Opened
    let link: LinkView
    let url: URL?
    let changed: () async -> Void
    @State private var copied = false
    @State private var qr = false
    @State private var options = false
    @State private var confirmOff = false
    @State private var busy = false
    /* Being turned off, from here or another screen: up to half a minute when no answer comes. */
    private var ending: Bool { store.keyChanges.ending.contains(link.id) }
    private var mayEnd: Bool { AddLinkPeople(store: store, folder: item).rights.mayEnd(madeBy: link.sharedById) }

    var body: some View {
        VStack(alignment: .leading, spacing: Alpine.Space.s3) {
            HStack(spacing: Alpine.Space.s3) {
                // The link icon is the brand blue; the words stay ink.
                Image(systemName: "link").font(.body.weight(.semibold)).foregroundStyle(Alpine.primary)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Anyone with the link can view").font(Theme.Text.callout.weight(.semibold)).foregroundStyle(Alpine.ink)
                    Text(describeLink(link) + (sharedOn(link.createdAt).map { " · made \($0)" } ?? ""))
                        .font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted).lineLimit(2)
                }
                Spacer(minLength: 0)
                if ending { Underway("Turning off") } else { Menu {
                    Group {
                        if mayEnd { Button("Password and end date", systemImage: "key") { options = true } }
                        Button(qr ? "Hide QR code" : "Show as QR code", systemImage: "qrcode") { qr.toggle() }.disabled(url == nil)
                        if let url { Button("Send the link", systemImage: "square.and.arrow.up") { LinkShare.present(url) } }
                        if mayEnd {
                            Divider()
                            Button("Turn off link", systemImage: "minus.circle", role: .destructive) { confirmOff = true }
                        }
                    }.menuItems()
                } label: {
                    Image(systemName: "ellipsis").font(.body.weight(.semibold)).foregroundStyle(Alpine.primary).frame(width: 36, height: 36)
                }
                .accessibilityLabel("More for this link") }
            }
            Button { copy() } label: {
                Label(copied ? "Copied" : "Copy link", systemImage: copied ? "checkmark" : "doc.on.doc").frame(maxWidth: .infinity)
            }
            .buttonStyle(SecondaryCapsuleStyle())
            .disabled(busy || ending)
            if qr, let url {
                VStack(spacing: Alpine.Space.s2) {
                    BrandQRCode(text: url.absoluteString, dots: true, label: "QR code for the link").frame(width: 180, height: 180)
                    Text("Whoever scans it, or a saved copy, can open “\(item.name)”\(link.hasPassword ? " with the password" : "") until the link ends.")
                        .font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted).multilineTextAlignment(.center)
                }
                .frame(maxWidth: .infinity).padding(Alpine.Space.s4)
                .background(Alpine.ground, in: RoundedRectangle(cornerRadius: Alpine.Radius.card))
            }
        }
        .padding(.vertical, Alpine.Space.s2)
        .alignmentGuide(.listRowSeparatorLeading) { _ in 0 }  // Else it starts at the button's words.
        .sheet(isPresented: $options) {
            LinkOptionsSheet(item: item, link: link, turnOff: { options = false; confirmOff = true }, changed: changed).environment(store)
        }
        .alert("Turn off this link?", isPresented: $confirmOff) {
            Button("Cancel", role: .cancel) {}
            Button("Turn off link", role: .destructive) { turnOff() }
        } message: {
            Text("It stops working for everyone who has it.")
        }
    }

    private func copy() {
        guard let url else {
            store.notify("This link is too old to show or change. Turn it off and make a new one.")
            return
        }
        UIPasteboard.general.setItems([["public.url": url]], options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(120)])
        copied = true
        let until = parseDate(link.expiresAt).map { " until \($0.formatted(.dateTime.day().month(.wide).locale(.dayMonth)))" } ?? ""
        store.notify("Link copied. Anyone with it can view “\(item.name)”\(until).")
        Task {
            try? await Task.sleep(for: .seconds(2))
            copied = false
        }
    }

    private func turnOff() {
        busy = true
        Task {
            do {
                try await store.turnOffLink(link, for: item)
                store.notify("Link turned off")
            } catch let partly as any WholeSentence {
                // Stopped, or it may be: it says what is left and whose that is.
                store.say(partly)
            } catch {
                if let words = ErrorWords.say(error, otherwise: "Try again.") { store.notify("Couldn’t turn the link off. " + words) }
            }
            await changed()
            busy = false
        }
    }
}

/* Password and end date for one link. The address doesn't change; the password is typed on the opener's device. */
struct LinkOptionsSheet: View {
    @Environment(DriveStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let item: Opened
    let link: LinkView
    let turnOff: () -> Void
    let changed: () async -> Void
    @State private var password = ""
    @State private var removePassword = false
    /* "keep" leaves the end date as it is; the rest set a new one from today. */
    @State private var ends = "keep"
    @State private var saving = false
    @State private var error = ""

    private static let expiries: [(value: String, label: String, days: Int?)] = [("", "Never", nil), ("7", "7 days", 7), ("30", "30 days", 30), ("365", "A year", 365)]

    /* Whoever holds the link can guess its password offline: the core refuses fewer than 8 characters (counted as it counts them). */
    private var shortPassword: Bool { !removePassword && !password.isEmpty && password.precomposedStringWithCanonicalMapping.unicodeScalars.count < 8 }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    RevealingSecureField(placeholder: link.hasPassword ? "Keep the current password" : "None", text: $password, content: nil)
                        .disabled(removePassword).alpineRow()
                    if link.hasPassword { Toggle("Remove the password", isOn: $removePassword).tint(Alpine.primaryFill).alpineRow() }
                } header: {
                    FieldLabel("Password")
                } footer: {
                    if shortPassword { Text("Use at least 8 characters.").foregroundStyle(Alpine.danger) }
                }
                Section {
                    if let current = parseDate(link.expiresAt) {
                        choice("keep", current.formatted(.dateTime.day().month(.wide).locale(.dayMonth)))
                    }
                    ForEach(Self.expiries, id: \.value) { option in choice(option.value, option.label) }
                } header: { FieldLabel("Ends") }
                if !error.isEmpty { Section { Text(error).foregroundStyle(Alpine.danger).alpineRow() } }
                Section {
                    Button("Turn off link", role: .destructive) { dismiss(); turnOff() }.alpineRow()
                }
            }
            .alpineGrouped()
            .navigationTitle("Password and end date")
            .navigationSubtitle(Text(item.name))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) { Button(saving ? "Saving…" : "Save") { save() }.disabled(saving || shortPassword) }
            }
            .onAppear { ends = link.expiresAt == nil ? "" : "keep" }
        }
    }

    private func choice(_ value: String, _ label: String) -> some View {
        Button { ends = value } label: {
            HStack {
                Text(label).foregroundStyle(Alpine.ink)
                Spacer()
                if ends == value { Image(systemName: "checkmark").fontWeight(.semibold).foregroundStyle(Alpine.primary) }
            }
            .contentShape(Rectangle())
        }
        .accessibilityAddTraits(ends == value ? .isSelected : [])
        .alpineRow()
    }

    private func save() {
        saving = true
        error = ""
        let newPassword: String?? = removePassword ? .some(nil) : (password.isEmpty ? nil : .some(password))
        let expires: Date?? = {
            if ends == "keep" { return nil }
            if ends == (link.expiresAt == nil ? "" : "__") { return nil }
            guard let days = Self.expiries.first(where: { $0.value == ends })?.days else { return .some(nil) }
            return .some(Calendar.current.date(byAdding: .day, value: days, to: .now))
        }()
        Task {
            do {
                _ = try await store.vault.updateLink(link, for: item, password: newPassword, expiresAt: expires)
                store.notify("Link updated")
                await changed()
                dismiss()
            } catch {
                if let words = ErrorWords.say(error) { self.error = words }
            }
            saving = false
        }
    }
}

/*
 * What tapping a person shows: the two roles with what they mean, Check it's Maya, and stopping
 * as a labelled red button, last (6.3).
 */
private struct PersonAccessSheet: View {
    @Environment(DriveStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let item: Opened
    let share: ShareView
    /* Their pin, when they are in Contacts: what a new role is sealed to. */
    let pin: ContactPin?
    /* Their account changed: the role waits for Review; stopping never does. */
    @State var changed: Bool
    /* Review settled their change here: the row behind this sheet stops saying so. */
    var settledChange: () -> Void = {}
    let reload: () async -> Void
    @State private var stopping = false
    @State private var busy = false
    /* Being stopped, from here or another screen: up to half a minute when no answer comes. */
    private var ending: Bool { store.keyChanges.ending.contains(share.id) }
    private var rights: ShareRights { AddLinkPeople(store: store, folder: item).rights }
    private var mayChange: Bool { rights.mayChange(madeBy: share.sharedById) }
    @State private var step: ContactStep?
    @State private var waiting: String?
    @State private var settled = false

    private var first: String { firstName(share.grantee.name.isEmpty ? share.grantee.email : share.grantee.name) }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    role("viewer", "Can view", "Open and download")
                    role("editor", "Can edit", item.isFolder ? "Add, rename and delete inside" : "Open, download and replace")
                } footer: {
                    VStack(alignment: .leading, spacing: Alpine.Space.s1) {
                        if let on = sharedOn(share.createdAt) { Text("Shared \(on)").foregroundStyle(Alpine.inkMuted) }
                        if pin == nil && mayChange { Text("Add \(first) to Contacts to change what they can do.").foregroundStyle(Alpine.inkMuted) }
                    }
                    .font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted)
                }
                if changed {
                    Section {
                        Button { step = .changed(AccountChange(contactId: share.grantee.id, name: share.grantee.name, email: share.grantee.email)) } label: {
                            HStack {
                                Text("\(first)’s account changed").foregroundStyle(Alpine.ink).lineLimit(1)
                                Spacer(minLength: Alpine.Space.s2)
                                Text("Review").fontWeight(.semibold).foregroundStyle(Alpine.primary)
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain).alpineRow()
                    }
                }
                if pin != nil {
                    Section {
                        Button("Check it’s \(first)") { step = .check(email: share.grantee.email, name: share.grantee.name) }
                            .foregroundStyle(Alpine.primary).alpineRow()
                    }
                }
                if rights.mayEnd(madeBy: share.sharedById) {
                    Section {
                        Button { stopping = true } label: {
                            Group {
                                if ending { Underway("Stopping") } else { Text("Stop sharing with \(first)").font(.body.weight(.semibold)).foregroundStyle(Alpine.danger) }
                            }
                            .frame(maxWidth: .infinity)
                        }
                        .disabled(busy || ending)
                        .listRowBackground(Alpine.dangerSoft)
                    }
                }
            }
            .listStyle(.insetGrouped)
            .alpineGrouped()
            .navigationTitle(share.grantee.name.isEmpty ? share.grantee.email : share.grantee.name)
            .navigationSubtitle(Text(share.grantee.email))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Back") { dismiss() } } }
            .contactSteps($step, store: store) { settled = true }
            .onChange(of: step) { _, now in
                guard now == nil else { return }
                // The role a changed account stopped belongs to this Review only: dismissed unsettled, it is dropped,
                // so a later, separate Check it's Maya never grants it.
                let value = settled ? waiting : nil
                waiting = nil
                // Review settled the change: the role may change again, and one it stopped runs again.
                guard settled else { return }
                settled = false
                changed = false
                settledChange()
                if let value { change(to: value) } else { Task { await reload() } }
            }
            .alert("Stop sharing with \(first)?", isPresented: $stopping) {
                Button("Cancel", role: .cancel) {}
                Button("Stop sharing", role: .destructive) { stop() }
            } message: {
                Text("They can’t open it any more. Copies they saved stay with them.")
            }
        }
        // Taller while their account changed, so Stop sharing (which never waits on Review) is in view without scrolling.
        .presentationDetents(changed ? [.fraction(0.72), .large] : [.medium, .large])
    }

    /* A choice for somebody who may change it; anybody else is shown only what it is. */
    @ViewBuilder private func role(_ value: String, _ label: String, _ detail: String) -> some View {
        let words = VStack(alignment: .leading, spacing: 2) {
            Text(label).foregroundStyle(Alpine.ink)
            Text(detail).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted)
        }
        if mayChange {
            Button { change(to: value) } label: {
                HStack {
                    words
                    Spacer()
                    if share.role == value { Image(systemName: "checkmark").fontWeight(.semibold).foregroundStyle(Alpine.primary) }
                }
                .contentShape(Rectangle())
            }
            .disabled(busy || ending || ((pin == nil || changed) && share.role != value))
            .accessibilityAddTraits(share.role == value ? .isSelected : [])
            .alpineRow()
        } else if share.role == value {
            words.accessibilityElement(children: .combine).alpineRow()
        }
    }

    /* A new role is the same share sealed again with it; the server replaces the old one. */
    private func change(to value: String) {
        guard value != share.role else { return }
        busy = true
        Task {
            do {
                guard let pin = try await store.vault.contacts().first(where: { $0.userId.lowercased() == share.grantee.id.lowercased() }) else { return }
                let shared = try await store.vault.changeRole(of: try await store.vault.checkGrantee(pin, for: item), on: item, to: value)
                if shared.trustChanged { Task { await store.refreshSigners(); await store.refreshMounts() } }
                let now = "\(first) \(value == "editor" ? "can edit" : "can view") “\(item.name)” now"
                // In one: a second notice would take the first one's place.
                if let left = shared.left { store.notify("\(now). \(left)", untilRead: true) } else { store.notify(now) }
                await reload()
                dismiss()
            } catch let change as AccountChangedError {
                waiting = value
                step = .changed(change.change)
            } catch {
                if let words = ErrorWords.say(error, otherwise: "Try again.") { store.notify("Couldn’t change what they can do. " + words) }
            }
            busy = false
        }
    }

    private func stop() {
        busy = true
        Task {
            do {
                try await store.revokeAndRotate(share, for: item)
                store.notify("\(share.grantee.name.isEmpty ? share.grantee.email : share.grantee.name) can’t open “\(item.name)” any more")
            } catch let partly as any WholeSentence {
                // Stopped, or it may be: it says what is left and whose that is.
                store.say(partly)
            } catch {
                if let words = ErrorWords.say(error, otherwise: "Try again.") { store.notify("Couldn’t stop sharing. " + words) }
            }
            await reload()
            busy = false
            dismiss()
        }
    }
}

/* MARK: People */

/* A person as initials on one of the four avatar tints, picked from their id so it never changes. */
struct PersonAvatar: View {
    let name: String
    let seed: String
    var size: CGFloat = 36

    private var initials: String {
        let words = name.split(whereSeparator: { $0 == " " || $0 == "." || $0 == "@" })
        let letters = words.prefix(2).compactMap(\.first).map { String($0).uppercased() }.joined()
        return letters.isEmpty ? "?" : letters
    }

    private var tone: (Color, Color) {
        let tones = [(Alpine.avatar1, Alpine.onAvatar1), (Alpine.avatar2, Alpine.onAvatar2), (Alpine.avatar3, Alpine.onAvatar3), (Alpine.avatar4, Alpine.onAvatar4)]
        // The web's hash (31 * h + UTF-16 unit, 32-bit) and |h| mod n, so a person has one colour everywhere.
        let hash = seed.utf16.reduce(Int32(0)) { $0 &* 31 &+ Int32($1) }
        return tones[abs(Int(hash % Int32(tones.count)))]
    }

    var body: some View {
        Text(initials).font(.system(size: size * 0.38, weight: .semibold)).foregroundStyle(tone.1)
            .frame(width: size, height: size).background(tone.0, in: Circle())
            .accessibilityHidden(true)
    }
}

/*
 * Twelve words in two columns, numbered, for reading aloud. Show as code gives the
 * same fingerprint as hex, as the web does, for checking against an app that still
 * shows it that way; the words are drawn from that code, so either matching means the same.
 */
struct FingerprintWordsView: View {
    let fingerprint: String
    @State private var code = false
    // At accessibility text sizes a long word doesn't fit half the width: one column, never a truncated word.
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let words = FingerprintWords.words(fingerprint) ?? []
        VStack(alignment: .leading, spacing: Alpine.Space.s2) {
            if code {
                Text(fingerprint).font(.body.monospaced()).foregroundStyle(Alpine.ink).textSelection(.enabled).speechSpellsOutCharacters()
                    .padding(.horizontal, Alpine.Space.s3).padding(.vertical, Alpine.Space.s2)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Alpine.ground, in: RoundedRectangle(cornerRadius: Alpine.Radius.control))
            } else {
                LazyVGrid(columns: Array(repeating: GridItem(.flexible()), count: typeSize.isAccessibilitySize ? 1 : 2), alignment: .leading, spacing: Alpine.Space.s2) {
                    ForEach(words.indices, id: \.self) { index in
                        HStack(spacing: 6) {
                            Text("\(index + 1)").font(.caption.monospacedDigit()).foregroundStyle(Alpine.inkMuted).frame(width: 18, alignment: .trailing)
                            Text(words[index]).font(.body.weight(.medium)).foregroundStyle(Alpine.ink)
                        }
                        .padding(.horizontal, Alpine.Space.s2).padding(.vertical, 6)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Alpine.ground, in: RoundedRectangle(cornerRadius: Alpine.Radius.control))
                    }
                }
                .accessibilityElement(children: .combine)
                .accessibilityLabel(words.joined(separator: ", "))
            }
            // Borderless, so only the words of the button toggle inside a list row.
            Button(code ? "Show as words" : "Show as code") { code.toggle() }
                .font(Theme.Text.footnote.weight(.semibold)).foregroundStyle(Alpine.primary).buttonStyle(.borderless)
        }
    }
}

/*
 * Contacts (docs/optional-verification.md 6.5): Add someone and Your twelve words first, so
 * neither is buried under a long list, then everyone added (Find someone from eight of them),
 * each with Verified or Not verified, an account that changed with Review, and Check it's Maya
 * (Check again once verified) and Remove in its menu.
 */
struct PeopleView: View {
    @Environment(AppModel.self) private var model
    @Environment(DriveStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var pins: [ContactPin] = []
    /* Where each stands on this phone, by lowercased id; nil until read, and when the guard couldn't be. */
    @State private var standings: [String: (verified: Bool, changed: Bool)]?
    @State private var standingsError: String?
    @State private var loaded = false
    @State private var error: String?
    @State private var step: ContactStep?
    @State private var removing: ContactPin?
    @State private var showingWords = false
    @State private var query = ""

    /* What the list shows under the filter, and what VoiceOver hears once typing pauses. */
    private var shown: [ContactPin] { PeopleFilter.shown(pins, query: query) }
    private var result: String? { PeopleFilter.result(shown: shown.count, of: pins.count, query: query) }
    /*
     * The session ended (a request found it gone, or the app left the signed-in state): People
     * closes, so MainView's "You've been signed out" isn't hidden behind it.
     */
    private var sessionOver: Bool { model.state != .signedIn || store.error == DriveStore.sessionEnded }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Button { step = .add(writer: nil) } label: { Label("Add someone", systemImage: "person.badge.plus").foregroundStyle(Alpine.primary) }.alpineRow()
                    Button { showingWords = true } label: { Label("Your twelve words", systemImage: "person.text.rectangle").foregroundStyle(Alpine.primary) }.alpineRow()
                } header: {
                    Text("People you share with").font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted).textCase(nil)
                }
                Section {
                    if loaded && pins.isEmpty {
                        Text("Nobody here yet").font(Theme.Text.headline).foregroundStyle(Alpine.ink)
                            .padding(.vertical, Alpine.Space.s2).alpineRow()
                    }
                    if let error { Text(error).foregroundStyle(Alpine.danger).alpineRow() }
                    // What this phone remembers couldn't be read: nobody is shown as verified, and acts wait.
                    if let standingsError {
                        VStack(alignment: .leading, spacing: Alpine.Space.s2) {
                            Text(standingsError).font(Theme.Text.callout).foregroundStyle(Alpine.ink)
                            Button("Try again") { Task { await load() } }.font(Theme.Text.callout.weight(.semibold)).buttonStyle(.borderless)
                        }
                        .padding(.vertical, Alpine.Space.s2).alpineRow()
                    }
                    if let result, shown.isEmpty {
                        Text(result).font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted).padding(.vertical, Alpine.Space.s2).alpineRow()
                    }
                    ForEach(shown) { pin in row(pin) }
                }
            }
            .listStyle(.insetGrouped)
            .alpineGrouped()
            .environment(\.defaultMinListRowHeight, 1)
            .findSomeone(offered: PeopleFilter.offered(count: pins.count, query: query), query: $query)
            // Said once typing pauses, not at every letter VoiceOver already echoes.
            .task(id: result) {
                guard let result else { return }
                try? await Task.sleep(for: .milliseconds(600))
                if !Task.isCancelled { AccessibilityNotification.Announcement(result).post() }
            }
            .navigationTitle("Contacts")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
            .sheet(isPresented: $showingWords) { OwnWordsSheet().environment(store) }
            .contactSteps($step, store: store)
            .onChange(of: step) { _, now in if now == nil { Task { await load() } } }
            .alert(removing.map { "Remove \($0.firstName)?" } ?? "", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } })) {
                Button("Cancel", role: .cancel) { removing = nil }
                Button("Remove", role: .destructive) {
                    guard let pin = removing else { return }
                    removing = nil
                    Task {
                        do {
                            try await store.vault.remove(pin.userId)
                            store.notify("\(pin.firstName) removed")
                            await store.refreshSigners()
                        } catch {
                            if let words = ErrorWords.say(error, otherwise: "Try again.") { store.notify("Couldn’t remove them. " + words) }
                        }
                        await load()
                    }
                }
            } message: {
                if let removing { Text("\(removing.firstName) keeps access to anything you’ve already shared.") }
            }
            .task { await load() }
        }
        .onChange(of: sessionOver, initial: true) { _, over in if over { dismiss() } }
    }

    private func row(_ pin: ContactPin) -> some View {
        let standing = standings?[pin.userId.lowercased()]
        let changed = standing?.changed == true
        let change = AccountChange(contactId: pin.userId, name: pin.name, email: pin.email)
        return Menu {
            Group {
                if changed {
                    Button("Review", systemImage: "person.crop.circle.badge.exclamationmark") { step = .changed(change) }
                }
                Button(standing?.verified == true ? "Check again" : "Check it’s \(pin.firstName)", systemImage: "checkmark.shield") {
                    step = .check(email: pin.email, name: pin.name)
                }
                Divider()
                Button("Remove", systemImage: "person.badge.minus", role: .destructive) { removing = pin }
            }.menuItems()
        } label: {
            HStack(spacing: Alpine.Space.s3) {
                PersonAvatar(name: pin.name, seed: pin.userId)
                VStack(alignment: .leading, spacing: 2) {
                    Text(pin.name.isEmpty ? pin.email : pin.name).foregroundStyle(Alpine.ink).lineLimit(1)
                    if changed {
                        Text("Account changed · \(Text("Review").foregroundStyle(Alpine.primary).fontWeight(.semibold))").font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted)
                    } else {
                        Text(pin.email).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted).lineLimit(1)
                    }
                }
                Spacer(minLength: 0)
                if let standing, !standing.changed { VerifiedLabel(verified: standing.verified) }
            }
            .frame(minHeight: Theme.row).contentShape(Rectangle())
        }
        .accessibilityLabel("More for \(pin.name)")
        .itemRow()
    }

    private func load() async {
        let vault = store.vault
        // Signed in again meanwhile, this screen stays: who was verified is no longer known, and the new session is asked.
        func replaced() -> Bool {
            if store.vault !== vault { standings = nil }
            return store.vault !== vault
        }
        do {
            let found = try await vault.contacts().sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
            if replaced() { return await load() }
            pins = found
            store.accountContacts = pins.count
            error = nil
        } catch {
            if replaced() { return await load() }
            // A session that ended is the store's to say (it closes People); anything else is said here.
            if endsSession(error) { store.report(error); return }
            if let words = ErrorWords.say(error, otherwise: "Try again.") { self.error = "This list couldn’t be opened. " + words }
        }
        do {
            var found = try await vault.contactStandings()
            // A change met this session (sharing, a share they made) is said too, until Continue or a check.
            for change in await vault.accountChanges().values { found[change.id] = (false, true) }
            if replaced() { return await load() }
            standings = found
            standingsError = nil
        } catch {
            if replaced() { return await load() }
            standings = nil
            if endsSession(error) { store.report(error); return }
            standingsError = ErrorWords.say(error, otherwise: GuardWords.unreadable)
        }
        loaded = true
    }
}

private extension View {
    /* People's search field, only while it is offered (PeopleFilter.offered): `.searchable` has no hidden state. */
    @ViewBuilder func findSomeone(offered: Bool, query: Binding<String>) -> some View {
        if offered {
            searchable(text: query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Find someone")
        } else {
            self
        }
    }
}

/*
 * Your twelve words: what others check when they add this person, read aloud from
 * here. A sheet from a row at the top of People and from Account, so it is a tap away
 * while someone waits on a call.
 *
 * What is guaranteed: each opening asks the server which identity it serves and, if
 * that is not the one this phone opened (keys replaced on another device), opens the
 * served one first (`Vault.currentOwnFingerprint`). The words are always computed from
 * the public keys the core re-derived from the private halves, never from served keys.
 * Without the server it says it couldn't reach HushOS rather than show words it can't
 * confirm. The sheet closes when the app leaves the signed-in state, another account
 * takes the phone, or a request (its own read included) finds the session ended; it is
 * not reopened by anything.
 */
struct OwnWordsSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(DriveStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var words: String?
    @State private var error: String?
    /* The account the words were opened for. */
    @State private var account: String?

    /* Signed in as whom; nil once signed out, checking or deleted, or once a request found the session ended. */
    private var signedIn: String? { model.state == .signedIn && store.error != DriveStore.sessionEnded ? model.user?.id : nil }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    if let words {
                        FingerprintWordsView(fingerprint: words).padding(.vertical, Alpine.Space.s2).alpineRow()
                    } else if let error {
                        Text(error).foregroundStyle(Alpine.danger).alpineRow()
                    } else {
                        ProgressView().accessibilityLabel("Opening your words").alpineRow()
                    }
                }
            }
            .listStyle(.insetGrouped)
            .alpineGrouped()
            .navigationTitle("Your twelve words")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        .presentationDetents([.medium, .large])
        .task {
            account = signedIn
            guard account != nil else { dismiss(); return }
            do { words = try await store.vault.currentOwnFingerprint() } catch {
                // A session that ended is the store's to say (and closes this sheet); anything else is said here.
                if endsSession(error) { store.report(error); return }
                if let words = ErrorWords.say(error, otherwise: "Couldn’t open them. Try again.") { self.error = words }
            }
        }
        .onChange(of: signedIn) { _, now in if now == nil || now != account { dismiss() } }
    }
}

/*
 * A QR code with the HushOS mark in the middle (HushOSKit's `BrandQR`, the web's look), dark on
 * white in both appearances with its quiet zone, so any camera reads it. Links are drawn in dots;
 * a code another device reads off this screen keeps square modules.
 */
struct BrandQRCode: View {
    let text: String
    let dots: Bool
    let label: String

    var body: some View {
        if let image = BrandQR.image(text, dots: dots) {
            Image(decorative: image, scale: 1).interpolation(.high).antialiased(true).resizable().scaledToFit()
                .padding(Alpine.Space.s2)
                .background(Color.white, in: RoundedRectangle(cornerRadius: Alpine.Radius.control, style: .continuous))
                .accessibilityElement().accessibilityLabel(label).accessibilityAddTraits(.isImage)
        }
    }
}
