import HushOSKit
import SwiftUI

/*
 * Sharing from family folders on the family's page (docs/family-sharing-design.md 1, 5): who can
 * share outside the family (No one, Managers, Everyone), a manager's to change and everyone's to
 * read, and, for managers, Shared outside the family where there is any: every share and link made
 * from the family's folders, with who made it, to whom, and End.
 */
extension DriveStore {
    /*
     * Who can share changed, as the session's own work: kept on this phone when no answer came, said
     * when refused, and the member list read again after (`readAgain`), so what the setting shows next is the list's.
     */
    func changeSharing(_ summary: GroupSummary, to policy: SharingPolicy) async {
        guard let session = beginSession() else { return }
        var answer: Answered<RoleEnd>?
        var failure: Error?
        do {
            answer = try await familyChange(session, of: summary.id) { try await $0.changeSharing(summary, to: policy) }
        } catch {
            failure = error
        }
        // What the gate's kept calls came to, before this one's own words.
        await sayKeptEnds(session)
        guard current(session) else { return }
        if let failure {
            if endsSession(failure) {
                report(failure)
                return
            }
            notify("Couldn’t change that. \(FamilyWords.error(failure))")
            await readAgain(summary, session: session)
            return
        }
        guard case .answered(let end)? = answer else { return }
        switch end {
        case .pending(let reason): notify("Saved on this device. \(reason)")
        case .refused(let words), .waiting(let words): notify("Couldn’t change that. \(words)")
        case .landed, .wiped: break
        }
        if end == .wiped { await refreshFamilies(force: true, session: session) } else { await readAgain(summary, session: session) }
    }

    /* Every share and link made from the family's folders (managers only). */
    func familySharesListing(_ groupId: String) async throws -> FamilySharesListing {
        try await GroupsAPI(drive: vault.api).familyShares(groupId)
    }

    /* A shared item, opened through the family folder's keys as listings open it; nil when this phone can't name it. */
    func familyItem(_ row: FamilyShareRow) async -> Opened? {
        if let known = known(row.nodeId, in: row.workspaceId) { return known }
        return await vault.item(NodeRef(workspaceId: row.workspaceId, nodeId: row.nodeId))
    }
}

/* Who can share and, for managers, Shared outside the family. */
struct FamilySharingSections: View {
    @Environment(DriveStore.self) private var store
    @Environment(\.dynamicTypeSize) private var typeSize
    let summary: GroupSummary
    let view: FamilyView

    /* A narrower choice waiting for "Change who can share?". */
    @State private var narrowing: SharingPolicy?
    /* The choice being sent: what the setting shows, locked, until the member list is read again. */
    @State private var sending: SharingPolicy?
    @State private var listing: FamilySharesListing?
    @State private var items: [String: Opened] = [:]
    @State private var listError: String?
    /* Counts the reads of the list: the one asked for last is the one shown. */
    @State private var reads = 0
    @State private var ending: FamilyShareRow?
    @State private var endingIds: Set<String> = []

    private var manages: Bool { store.manages(summary.id) }
    /* The member list is the one last checked, not one kept for reading while a check gets no answer: only that one is changed. */
    private var checked: Bool {
        if case .accepted = store.familyStates[summary.id] { return true }
        return false
    }
    private static let choices: [SharingPolicy] = [.off, .managers, .everyone]

    var body: some View {
        Section {
            if manages {
                // The choice under its words at the largest text sizes: beside them "Everyone" was cut into pieces.
                let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: Alpine.Space.s1)) : AnyLayout(HStackLayout(spacing: Alpine.Space.s2))
                layout {
                    Text(FamilySharingWords.whoCan).foregroundStyle(Alpine.ink).accessibilityHidden(true)
                    if !typeSize.isAccessibilitySize { Spacer(minLength: Alpine.Space.s2) }
                    if sending != nil { ProgressView().controlSize(.small).accessibilityLabel("Saving") }
                    Picker(FamilySharingWords.whoCan, selection: Binding(get: { sending ?? view.sharing }, set: { choose($0) })) {
                        ForEach(Self.choices, id: \.self) { policy in Text(FamilySharingWords.label(policy)).tag(policy) }
                    }
                    .pickerStyle(.menu).tint(Alpine.primary).labelsHidden()
                    .disabled(view.unknownPolicies || sending != nil || !checked)
                }
                .padding(.vertical, Alpine.Space.s1)
                .frame(minHeight: Theme.row)
                .itemRow()
                .alert(FamilySharingWords.narrowTitle, isPresented: Binding(get: { narrowing != nil }, set: { if !$0 { narrowing = nil } })) {
                    narrowButtons
                } message: {
                    Text(FamilySharingWords.narrowBody)
                }
                if view.unknownPolicies {
                    Text(FamilySharingWords.unknownPolicies).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted).alpineRow()
                }
            } else {
                SettingsRow(title: FamilySharingWords.whoCan, value: FamilySharingWords.label(view.sharing)).alpineRow()
            }
        }
        .task(id: "\(view.sharesAsOf)-\(manages)") { if manages { await load() } }
        // Only with something in it, or a reason it couldn't be read.
        if manages, listError != nil || listing?.rows.isEmpty == false {
            Section {
                if let listError {
                    Text(listError).font(Theme.Text.callout).foregroundStyle(Alpine.danger).alpineRow()
                    Button("Try again") { Task { await load() } }.foregroundStyle(Alpine.primary).alpineRow()
                } else if let listing {
                    ForEach(listing.rows) { row in shareRow(row) }
                }
            } header: {
                SectionTitle("Shared outside the family")
            }
        }
    }

    @ViewBuilder private func shareRow(_ row: FamilyShareRow) -> some View {
        let name = items[row.id]?.name ?? "An item"
        let by = (row.sharedBy?.shown).map { " · shared by \($0)" } ?? ""
        HStack(spacing: Alpine.Space.s1) {
            HStack(spacing: Alpine.Space.s3) {
                if let item = items[row.id] { FileMark(item: item) } else { Image(systemName: "questionmark.folder").foregroundStyle(Alpine.inkMuted).frame(width: Theme.mark) }
                VStack(alignment: .leading, spacing: 2) {
                    Text(name).foregroundStyle(Alpine.ink).lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
                    // Whole: this is who can see it.
                    Text((row.isLink ? FamilySharingWords.link(password: row.hasPassword == true) : "With \(row.grantee?.shown ?? "someone")") + by).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted)
                }
                Spacer(minLength: 0)
            }
            .accessibilityElement(children: .combine)
            Menu {
                Button("End this share", systemImage: "minus.circle", role: .destructive) { ending = row }.menuItems()
            } label: {
                Image(systemName: "ellipsis").dynamicTypeSize(...DynamicTypeSize.xxxLarge).foregroundStyle(Alpine.inkMuted).frame(width: 44, height: 44).contentShape(Rectangle())
            }
            .buttonStyle(.borderless).disabled(endingIds.contains(row.id))
            .accessibilityLabel("More for \(name)")
            .padding(.trailing, -Alpine.Space.s3)
        }
        .padding(.vertical, 6)
        .frame(minHeight: Theme.row)
        .itemRow()
        .alert(FamilySharingWords.endTitle, isPresented: Binding(get: { ending == row }, set: { if !$0 { ending = nil } })) {
            Button("End", role: .destructive) { end(row) }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text(FamilySharingWords.endBody)
        }
    }

    @ViewBuilder private var narrowButtons: some View {
        Button("Change", role: .destructive) {
            if let next = narrowing { change(to: next) }
            narrowing = nil
        }
        Button("Cancel", role: .cancel) { narrowing = nil }
    }

    /* A narrower choice asks first (what it no longer allows ends at once); a wider one goes. */
    private func choose(_ next: SharingPolicy) {
        guard next != view.sharing, sending == nil else { return }
        if view.sharing.narrows(to: next) { narrowing = next } else { change(to: next) }
    }

    private func change(to next: SharingPolicy) {
        // Asked again here: a check can have got no answer while the question was up.
        guard checked, !view.unknownPolicies, sending == nil else { return }
        sending = next
        Task {
            await store.changeSharing(summary, to: next)
            sending = nil
            if manages { await load() }
        }
    }

    private func load() async {
        reads += 1
        let mine = reads
        do {
            let read = try await store.familySharesListing(summary.id)
            var found: [String: Opened] = [:]
            for row in read.rows { if let item = await store.familyItem(row) { found[row.id] = item } }
            // An earlier read still naming its items would put back what a key change ended meanwhile.
            guard mine == reads else { return }
            listing = read
            items = found
            // A question about a share that ended meanwhile goes with its row.
            if let asked = ending, !read.rows.contains(where: { $0.id == asked.id }) { ending = nil }
            listError = nil
        } catch {
            guard mine == reads else { return }
            // A read given up (the page left) says nothing.
            if ErrorWords.say(error) != nil { listError = "Couldn’t load what’s shared." }
        }
    }

    private func end(_ row: FamilyShareRow) {
        ending = nil
        endingIds.insert(row.id)
        Task {
            do {
                try await store.vault.endFamilyShare(row)
            } catch let partly as FamilyEndUnlisted {
                store.notify(partly.localizedDescription, important: true)
            } catch {
                if let words = ErrorWords.say(error, otherwise: "Try again.") { store.notify("Couldn’t end that. " + words) }
            }
            endingIds.remove(row.id)
            await store.loadFamilyGrants(row.workspaceId)
            await load()
        }
    }
}
