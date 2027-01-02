import HushOSKit
import SwiftUI

/*
 * What a family's stand-in is offered on their own page (docs/groups-design.md 3.7): asking from their row, taking it back while it
 * runs, and one button once it can be done.
 */

/* One's own take-over, where the checked list names this account and the server says that it runs. */
func ownTakeover(_ takeover: FamilyTakeover?, standIn: String?, me: String) -> FamilyTakeover? {
    guard let takeover, let standIn, standIn.lowercased() == me.lowercased(), takeover.userId.lowercased() == me.lowercased() else { return nil }
    return takeover
}

/* What one's own row offers. Taking it back is there whatever the server takes now. */
struct OwnTakeoverItem: View {
    @Environment(DriveStore.self) private var store
    let groupId: String
    let running: Bool
    let ref: FamilyMemberRef

    var body: some View {
        if running {
            Button("Cancel request", systemImage: "xmark") { store.stopTakeover(groupId, member: ref) }
        } else {
            Button("Take over the family", systemImage: "person.badge.clock") { store.askRole(RoleAsk(groupId: groupId, member: ref, kind: .askTakeover)) }
        }
    }
}

/* The button at the top of the page, once `due` and while the server takes one, which also judges the press. */
struct TakeOverNow: View {
    @Environment(DriveStore.self) private var store
    let groupId: String
    let due: Bool

    var body: some View {
        if due, store.standInsOffered {
            Section {
                Button { store.takeOver(groupId) } label: { Text("Take over").frame(maxWidth: .infinity) }
                    .buttonStyle(PrimaryCapsuleStyle())
                    .disabled(store.roleChanges.busy != nil)
                    .bareRow()
            }
        }
    }
}

/* In the stand-in's row, for everybody in the family. */
struct TakeOverWhen: View {
    let ready: Date
    @State private var past = false

    var body: some View {
        Text(TakeoverWords.when(ready, past: past)).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted).whenPast(ready, $past)
    }
}

extension View {
    /* `past` turns true at `moment`, on a screen left open too. On a view that is always there: one that draws nothing runs no task. */
    func whenPast(_ moment: Date?, _ past: Binding<Bool>) -> some View {
        task(id: moment) {
            past.wrappedValue = moment.map { $0 <= .now } ?? false
            guard let moment else { return }
            // Again after every wait: a phone that slept wakes late, and its clock may have been set.
            while !past.wrappedValue {
                // Cancelled, another moment or the screen's end took over: nothing more is written.
                do { try await Task.sleep(for: .seconds(min(max(moment.timeIntervalSinceNow, 1), 60))) } catch { return }
                past.wrappedValue = moment <= .now
            }
        }
    }
}

extension DriveStore {
    /* The stand-in takes the family over, in one tap: they asked for it 30 days ago. */
    func takeOver(_ groupId: String) {
        guard let summary = familyList?.first(where: { $0.id == groupId }), let session = beginSession(), let token = roleChanges.begin(session.owner.api.session.userId) else { return }
        Task {
            defer { roleChanges.end(token) }
            do {
                let end = try await inFamily(session, { try await $0.takeOver(summary) })
                await sayKeptEnds(session)
                guard current(session) else { return }
                switch end {
                case nil: break
                case .landed?: notify(TakeoverWords.landed(summary.name))
                case .pending(let reason)?: notify("Saved on this device. \(reason)")
                case .refused(let words)?, .waiting(let words)?: notify(words)
                case .wiped?: return await refreshFamilies(force: true, session: session)
                }
            } catch {
                guard current(session) else { return }
                if endsSession(error) { return report(error) }
                notify("Couldn’t take over. \(FamilyWords.error(error))")
            }
            await readTakeoverAgain(groupId)
        }
    }

    /* Asked for, once the question was answered: who manages the family is told, and the page shows from when it can be taken over. */
    func askTakeover(_ ask: RoleAsk, _ summary: GroupSummary, _ session: Session) {
        guard let token = roleChanges.begin(ask.member.userId) else { return }
        Task {
            defer { roleChanges.end(token) }
            do {
                let refused = try await inFamily(session, { try await $0.askTakeover(summary) }) ?? nil
                guard current(session) else { return }
                if let refused { notify(refused) }
            } catch {
                guard current(session) else { return }
                if endsSession(error) { return report(error) }
                notify("Couldn’t ask. \(FamilyWords.error(error))")
            }
            await readTakeoverAgain(summary.id)
        }
    }
}
