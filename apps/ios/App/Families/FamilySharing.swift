import HushOSKit
import SwiftUI

/*
 * Sharing from family folders on the family's page (docs/family-sharing-design.md 1, 5): the
 * Sharing setting (Off, Managers, Everyone), a manager's to change and everyone's to read, and,
 * for managers, Shared outside the family: every share and link made from the family's folders,
 * with who made it, to whom, and End.
 */
extension DriveStore {
    /*
     * The family's Sharing setting changed, as the session's own work: kept on this phone when no answer came, said
     * when refused. Whether it landed, as soon as that is known: the family is read again after, its folders listed
     * with it, and the setting doesn't wait for that.
     */
    func changeSharing(_ summary: GroupSummary, to policy: SharingPolicy) async -> Bool {
        guard let session = beginSession() else { return false }
        var answer: Answered<RoleEnd>?
        var failure: Error?
        do {
            answer = try await familyAnswer(session) { try await $0.changeSharing(summary, to: policy) }
        } catch {
            failure = error
        }
        // What the gate's kept calls came to, before this one's own words.
        await sayKeptEnds(session)
        guard current(session) else { return false }
        if let failure {
            if endsSession(failure) {
                report(failure)
                return false
            }
            notify("Couldn’t change that. \(FamilyWords.error(failure))")
            Task { await refreshFamily(summary, session: session) }
            return false
        }
        guard case .answered(let end)? = answer else { return false }
        switch end {
        case .pending(let reason): notify("Saved on this device. \(reason)")
        case .refused(let words), .waiting(let words): notify("Couldn’t change that. \(words)")
        case .landed, .wiped: break
        }
        Task { if end == .wiped { await refreshFamilies(force: true, session: session) } else { await refreshFamily(summary, session: session) } }
        return end == .landed
    }

    /* Every share and link made from the family's folders (managers only). */
    func familySharesListing(_ groupId: String) async throws -> FamilySharesListing {
        try await GroupsAPI(drive: vault.api).familyShares(groupId)
    }

    /* A shared item's name, opened through the family folder's keys as listings open it; nil when this phone can't name it. */
    func familyItemName(_ row: FamilyShareRow) async -> String? {
        if let known = known(row.nodeId, in: row.workspaceId) { return known.name }
        return await vault.item(NodeRef(workspaceId: row.workspaceId, nodeId: row.nodeId))?.name
    }
}

/* The Sharing setting and, for managers, Shared outside the family. */
struct FamilySharingSections: View {
    @Environment(DriveStore.self) private var store
    let summary: GroupSummary
    let view: FamilyView

    /* A narrower choice waiting for "Change who can share?". */
    @State private var narrowing: SharingPolicy?
    /* The choice being sent. */
    @State private var sending: SharingPolicy?
    /* The last one that landed, and the member list it was made over: it stands until this phone shows another. */
    @State private var landed: (policy: SharingPolicy, over: String)?
    @State private var listing: FamilySharesListing?
    @State private var names: [String: String] = [:]
    @State private var listError: String?
    @State private var ending: FamilyShareRow?
    @State private var endingIds: Set<String> = []

    private var manages: Bool { store.manages(summary.id) }
    /* What the setting is now, as far as this phone knows: what it shows, and what a choice narrows from. */
    private var sharing: SharingPolicy {
        if let sending { return sending }
        if let landed, landed.over == view.rosterDigest { return landed.policy }
        return view.sharing
    }
    private static let choices: [SharingPolicy] = [.off, .managers, .everyone]

    var body: some View {
        Section {
            if manages {
                HStack(spacing: Alpine.Space.s2) {
                    Text("Sharing").foregroundStyle(Alpine.ink).accessibilityHidden(true)
                    Spacer(minLength: Alpine.Space.s2)
                    if sending != nil { ProgressView().controlSize(.small).accessibilityLabel("Saving") }
                    Picker("Sharing", selection: Binding(get: { sharing }, set: { choose($0) })) {
                        ForEach(Self.choices, id: \.self) { policy in Text(FamilySharingWords.label(policy)).tag(policy) }
                    }
                    .pickerStyle(.menu).tint(Alpine.primary).labelsHidden()
                    .disabled(view.unknownPolicies || sending != nil)
                }
                .alpineRow()
                .alert(FamilySharingWords.narrowTitle, isPresented: Binding(get: { narrowing != nil }, set: { if !$0 { narrowing = nil } })) {
                    narrowButtons
                } message: {
                    Text(FamilySharingWords.narrowBody)
                }
                if view.unknownPolicies {
                    Text(FamilySharingWords.unknownPolicies).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted).alpineRow()
                }
            } else {
                LabeledContent("Sharing", value: FamilySharingWords.label(view.sharing)).alpineRow()
            }
        }
        if manages {
            Section {
                if let listError {
                    Text(listError).font(Theme.Text.callout).foregroundStyle(Alpine.danger).alpineRow()
                    Button("Try again") { Task { await load() } }.foregroundStyle(Alpine.primary).alpineRow()
                } else if let listing {
                    if listing.rows.isEmpty {
                        Text(FamilySharingWords.nothingShared).font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted).alpineRow()
                    }
                    ForEach(listing.rows) { row in shareRow(row) }
                } else {
                    ProgressView().frame(maxWidth: .infinity).padding(.vertical, Alpine.Space.s2).bareRow()
                }
            } header: {
                SectionTitle("Shared outside the family")
            }
            .task(id: "\(summary.id)-\(view.rosterDigest)") { await load() }
        }
    }

    @ViewBuilder private func shareRow(_ row: FamilyShareRow) -> some View {
        let with = row.isLink ? "Link" : "With \(row.grantee?.shown ?? "someone")"
        let detail = row.sharedBy.map { "Shared by \($0.shown) · \(with)" } ?? with
        HStack(spacing: Alpine.Space.s3) {
            VStack(alignment: .leading, spacing: 2) {
                Text(names[row.id] ?? "An item").foregroundStyle(Alpine.ink).lineLimit(1)
                Text(detail).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted).lineLimit(1)
            }
            Spacer(minLength: Alpine.Space.s2)
            Button("End", role: .destructive) { ending = row }
                .buttonStyle(.borderless).disabled(endingIds.contains(row.id))
        }
        .frame(minHeight: Theme.row)
        .alpineRow()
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
        guard next != sharing, sending == nil else { return }
        if sharing.narrows(to: next) { narrowing = next } else { change(to: next) }
    }

    private func change(to next: SharingPolicy) {
        let over = view.rosterDigest
        sending = next
        Task {
            if await store.changeSharing(summary, to: next) { landed = (next, over) }
            sending = nil
            if manages { await load() }
        }
    }

    private func load() async {
        do {
            let read = try await store.familySharesListing(summary.id)
            var found: [String: String] = [:]
            for row in read.rows { if let name = await store.familyItemName(row) { found[row.id] = name } }
            listing = read
            names = found
            listError = nil
        } catch {
            if let words = ErrorWords.say(error, otherwise: "Try again.") { listError = "Couldn’t load what’s shared. " + words }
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
