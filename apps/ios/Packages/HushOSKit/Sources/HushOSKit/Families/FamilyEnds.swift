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
 * Which families this process may write into, and the one place that says so: an editor's save on its way and every write's last gate
 * (`Vault.finalGate`) ask here each time, right before they send, on any thread, and never what a screen last showed. Yes, while the
 * last check that ended accepted began after the last refusal of the families' list, and none stands. A list that comes opens nothing by
 * itself. Android's FamilyWrites is the same.
 */
public final class FamilyStanding: Sendable {
    /* `began`: the refusals there were as the check began. `sure`: none without an answer came since. */
    private struct Check: Equatable {
        var began: Int
        var sure = true
    }
    private struct State {
        var checks: [String: Check] = [:]
        var refusals = 0
        var refusal: (any Error)?
        var listener: (@Sendable () -> Void)?
        func stands(_ check: Check) -> Bool { refusal == nil && check.began == refusals }
    }
    private let state = OSAllocatedUnfairLock(initialState: State())

    func has(_ groupId: String) -> Bool { state.withLock { state in state.checks[groupId.lowercased()].map { $0.sure && state.stands($0) } ?? false } }
    /*
     * No check of it ended accepted here since the last refusal, or none did at all (its folders are open before its first one
     * ends): what is on its way waits for the next, which comes by itself.
     */
    func waits(_ groupId: String) -> Bool { state.withLock { state in state.checks[groupId.lowercased()].map { !state.stands($0) } ?? true } }
    /* The list came again and one of them wasn't checked since. One whose check got no answer waits for the next round. */
    public var due: Bool { state.withLock { state in state.refusal == nil && state.checks.values.contains { $0.sure && !state.stands($0) } } }

    /* The refusals there were so far. */
    var refusals: Int { state.withLock { $0.refusals } }
    func accepted(_ groupId: String, began: Int) { change { $0.checks[groupId.lowercased()] = Check(began: began) } }
    /* Its check got no answer; `nil`: none of them was asked about. Those not checked since the last refusal stay `due` then. */
    func unsure(_ groupId: String?) {
        change { state in
            for id in groupId.map({ [$0.lowercased()] }) ?? state.checks.filter({ $0.value.began == state.refusals }).map(\.key) { state.checks[id]?.sure = false }
        }
    }
    func ended(_ groupId: String) { change { $0.checks[groupId.lowercased()] = nil } }

    /* The refusal of the families' list that stands, if one does: nothing read before it opens a family after it. */
    public var listRefusal: (any Error)? { state.withLock { $0.refusal } }
    /* That refusal, and the refusals there were with it, once `closed` of them closed what was open: whoever asked for the list, the screens close by it. */
    public func refusal(after closed: Int) -> (why: any Error, refusals: Int)? {
        state.withLock { state in state.refusals == closed ? nil : state.refusal.map { ($0, state.refusals) } }
    }
    func listRefused(_ why: any Error) { change { ($0.refusal, $0.refusals) = (why, $0.refusals + 1) } }
    func listCame() { change { $0.refusal = nil } }
    /* Whether `shown`, which would have a family open, waits for the list. An end always lands. */
    public func holds(_ shown: FamilyState) -> Bool { listRefusal != nil && !FamilyReleases.letsGo(shown) }

    private func change(_ body: @Sendable (inout State) -> Void) {
        let listener = state.withLock { state -> (@Sendable () -> Void)? in
            let (before, refusals, stood) = (state.checks, state.refusals, state.refusal == nil)
            body(&state)
            return state.checks == before && state.refusals == refusals && (state.refusal == nil) == stood ? nil : state.listener
        }
        listener?()
    }

    /* Called after each change, on whatever thread made it. */
    public func listen(_ listener: (@Sendable () -> Void)?) { state.withLock { $0.listener = listener } }
}
