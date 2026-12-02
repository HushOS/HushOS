import Foundation

/*
 * The work each family check asks for, one pass per family at a time (the web's `queued` in
 * family-work.ts). Asked for while one runs, only the latest is kept, and runs once when that one
 * ends: what a check found while the last pass was still reading is never dropped. `stands` is
 * whether the asking session is still the one signed in: a pass whose session ended never starts,
 * and one still winding down holds up no pass of the next session.
 */
@MainActor
public final class FamilyPasses {
    private struct Pass {
        let id = UUID()
        let stands: @MainActor () -> Bool
        let work: @MainActor @Sendable () async -> Void
    }

    private var running: [String: Pass] = [:]
    private var queued: [String: Pass] = [:]

    public init() {}

    public func ask(_ groupId: String, while stands: @escaping @MainActor () -> Bool, _ work: @escaping @MainActor @Sendable () async -> Void) {
        guard stands() else { return }
        let pass = Pass(stands: stands, work: work)
        if let now = running[groupId], now.stands() { queued[groupId] = pass } else { start(pass, groupId) }
    }

    private func start(_ pass: Pass, _ groupId: String) {
        running[groupId] = pass
        // Its own work, never under the check that asked for it.
        FamilySync.taskOutsidePass { [self] in
            await pass.work()
            // Another session's pass took its place meanwhile: what is queued is that one's to run.
            guard running[groupId]?.id == pass.id else { return }
            running[groupId] = nil
            if let next = queued.removeValue(forKey: groupId), next.stands() { start(next, groupId) }
        }
    }
}
