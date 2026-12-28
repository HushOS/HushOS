import os

/*
 * The folders of families that ended for this account (`FamilySync.end`), as its sync found them: the vault holds it, so whichever
 * of this process's checks found the end, the screens hear of it. They only follow: what was unsaved in the folders is gone by then.
 */
public final class FamilyEnds: Sendable {
    private let state = OSAllocatedUnfairLock(initialState: (folders: Set<String>(), listener: (@Sendable () -> Void)?.none))

    public init() {}

    public func has(_ workspaceId: String) -> Bool { state.withLock { $0.folders.contains(workspaceId.lowercased()) } }

    func post(_ workspaces: [String]) {
        let listener = state.withLock { state -> (@Sendable () -> Void)? in
            state.folders.formUnion(workspaces.map { $0.lowercased() })
            return state.listener
        }
        listener?()
    }

    /* Accepted again (invited back). */
    func over(_ workspaces: [String]) { state.withLock { $0.folders.subtract(workspaces.map { $0.lowercased() }) } }

    /* Called after each post, on whatever thread found the end. */
    public func listen(_ listener: (@Sendable () -> Void)?) { state.withLock { $0.listener = listener } }
}
