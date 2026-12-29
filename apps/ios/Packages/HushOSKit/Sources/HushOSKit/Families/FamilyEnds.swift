import os

/*
 * The families that ended for an account of this process (`FamilySync.end`), whichever of its vaults or checks found it: a count that
 * only grows, and where it stood at each folder's last end. The screens hold the count from when they opened something (an editor, one
 * waiting to come back, a notice about one) and ask whether its folder's family ended since: being let in again takes nothing of that
 * back, so an end is heard however soon the next acceptance follows. What was unsaved in the folders is gone by then.
 */
public final class FamilyEnds: Sendable {
    private struct Heard {
        var count = 0
        var last: [String: Int] = [:]
        var listener: (@Sendable () -> Void)?
    }
    private let heard = OSAllocatedUnfairLock(initialState: Heard())

    public init() {}

    public var count: Int { heard.withLock { $0.count } }

    public func ended(_ workspaceId: String, of userId: String, since: Int) -> Bool {
        heard.withLock { $0.last[Self.key(userId, workspaceId), default: 0] > since }
    }

    func post(_ workspaces: [String], of userId: String) {
        let listener = heard.withLock { heard -> (@Sendable () -> Void)? in
            heard.count += 1
            for workspace in workspaces { heard.last[Self.key(userId, workspace)] = heard.count }
            return heard.listener
        }
        listener?()
    }

    /* Called after each post, on whatever thread found the end. */
    public func listen(_ listener: (@Sendable () -> Void)?) { heard.withLock { $0.listener = listener } }

    private static func key(_ userId: String, _ workspaceId: String) -> String { "\(userId.lowercased()) \(workspaceId.lowercased())" }
}

/*
 * The families whose last check in this process ended accepted, as the sync has them: asked by a save on its way on any thread, never
 * of what a screen last showed (a check a save itself asked for while it waited out a key change is shown by none).
 */
public final class FamilyStanding: Sendable {
    private let state = OSAllocatedUnfairLock(initialState: (families: Set<String>(), listener: (@Sendable () -> Void)?.none))

    func has(_ groupId: String) -> Bool { state.withLock { $0.families.contains(groupId.lowercased()) } }
    func add(_ groupId: String) { change { $0.insert(groupId.lowercased()) } }
    func remove(_ groupId: String) { change { $0.remove(groupId.lowercased()) } }
    func removeAll() { change { $0 = [] } }

    private func change(_ body: @Sendable (inout Set<String>) -> Void) {
        let listener = state.withLock { state -> (@Sendable () -> Void)? in
            let before = state.families
            body(&state.families)
            return state.families == before ? nil : state.listener
        }
        listener?()
    }

    /* Called after each change, on whatever thread made it. */
    public func listen(_ listener: (@Sendable () -> Void)?) { state.withLock { $0.listener = listener } }
}
