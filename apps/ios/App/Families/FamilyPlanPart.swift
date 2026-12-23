import HushOSKit
import SwiftUI

/* A family's plan as last read here, and this account's own figures from the same round (what is free in the family's pool). */
struct FamilyPlanRead: Sendable {
    var plan: FamilyPlan?
    var allowance: StorageAllowance?
}

extension DriveStore {
    /*
     * The family's plan and what is free, read for the session that asked. An answer takes the last one's place, "no billing
     * here" included; a read that failed leaves what the page showed, and says so only where it had nothing to show.
     */
    func readFamilyPlan(_ groupId: String) async {
        guard let session = beginSession() else { return }
        let owner = session.owner.api.session
        let question = familyPlans[groupId, default: PageRead()].ask()
        async let allowance = try? Auth.storage(as: owner)
        let plan: FamilyPlan?
        do { plan = try await Auth.familyPlan(groupId, as: owner) } catch {
            // Left meanwhile (another page, a session that ended): no answer, and nothing to say about it.
            if current(session), !Task.isCancelled { familyPlans[groupId]?.fail(FamilyWords.error(error), to: question) }
            return
        }
        // An earlier round's figures never stand beside this plan: the pool may have shrunk or filled since.
        let read = FamilyPlanRead(plan: plan, allowance: await allowance)
        guard current(session) else { return }
        familyPlans[groupId]?.answer(read, to: question)
    }
}

/*
 * Plan and storage on the family's page, to read: what is free over the pool's meter, who stores how much (each person's own
 * for those who manage the family, as the server rounds it), then the plan, its places and who pays. No price, link or
 * button, and nothing about where plans are bought (App Review 3.1.1, 3.1.3(f)).
 */
struct FamilyPlanSections: View {
    let shown: FamilyPlanShown
    let again: () -> Void

    var body: some View {
        switch shown {
        case .reading:
            Section { ProgressView().frame(maxWidth: .infinity).padding(.vertical, Alpine.Space.s4).bareRow() }
        case .failed:
            Section {
                Text("Couldn’t load the plan.").font(Theme.Text.callout).foregroundStyle(Alpine.danger).alpineRow()
                Button("Try again", action: again).foregroundStyle(Alpine.primary).alpineRow()
            }
        case .lines(let lines): plan(lines)
        case .nothing: EmptyView()
        }
    }

    @ViewBuilder private func plan(_ lines: FamilyPlanLines) -> some View {
        if let pool = lines.pool {
            Section {} header: {
                VStack(alignment: .leading, spacing: Alpine.Space.s3) {
                    if pool.free > 0 {
                        ViewThatFits(in: .horizontal) {
                            HStack(alignment: .firstTextBaseline, spacing: Alpine.Space.s2) { free(pool) }
                            VStack(alignment: .leading, spacing: 0) { free(pool) }
                        }
                        .accessibilityElement(children: .combine)
                    } else {
                        Text(FamilyPlanLines.full).font(Theme.Text.headline).foregroundStyle(Alpine.danger)
                    }
                    StorageMeter(used: pool.used, quota: pool.quota, simple: true)
                }
                .padding(.horizontal, Alpine.Space.s1)
                .textCase(nil)
                .listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: Alpine.Space.s2, trailing: 0))
            }
        }
        rows(lines.storage)
        rows(lines.plan)
    }

    @ViewBuilder private func free(_ pool: FamilyPlanLines.Pool) -> some View {
        Text(formatSpace(pool.free)).font(Theme.Text.titleLarge).foregroundStyle(Alpine.ink)
        Text("free").font(.body).foregroundStyle(Alpine.inkMuted)
    }

    @ViewBuilder private func rows(_ rows: [FamilyPlanLines.Row]) -> some View {
        if !rows.isEmpty { Section { ForEach(rows) { SettingsRow(title: $0.label, value: $0.value).alpineRow() } } }
    }
}
