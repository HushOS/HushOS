import Foundation

/*
 * Work that belongs to the session it began in (the vault it read through), as Android's
 * SessionGate: an operation captures its session once, at its outermost entry (`begin`), and
 * passes that token down. A request never starts for a session that has ended or changed, and
 * what it answers (rows, a refusal, a 401) comes back only while that session is still the
 * current one, so a new session never shows the last one's families and a late "signed out"
 * never ends it. Every step after a suspension checks the same token (`current`). `reset` moves
 * the generation on and cancels everything still running.
 */
/* What a screen's action came to (`SessionGate.answer`): its answer, or dropped, which changes nothing on screen. */
public enum Answered<T: Sendable>: Sendable {
    case answered(T)
    case dropped
}

@MainActor
public final class SessionGate<Owner: AnyObject & Sendable> {
    /* Where an operation began: its session's owner, and the gate's generation then. */
    public struct Token: Sendable, Equatable {
        public let owner: Owner
        let generation: UInt64

        public static func == (a: Token, b: Token) -> Bool { a.owner === b.owner && a.generation == b.generation }
    }

    private var generation: UInt64 = 0
    private var running: [UUID: @Sendable () -> Void] = [:]
    /* The session's owner now; nil when there is none. */
    public var session: () -> Owner?

    public init(session: @escaping () -> Owner? = { nil }) { self.session = session }

    /* The session now, as the token every later step checks; nil without one. */
    public func begin() -> Token? { session().map { Token(owner: $0, generation: generation) } }

    /* Whether work that began at `token` still belongs to the session now. */
    public func current(_ token: Token) -> Bool { token.generation == generation && session() === token.owner }

    /* The session ended, or is replaced: nothing that began before it lands, and what runs is cancelled. */
    public func reset() {
        generation += 1
        let cancels = running.values
        running = [:]
        for cancel in cancels { cancel() }
    }

    /*
     * `work` against the token's own owner, its answer or failure; nil when that session ended
     * or changed before the work could start, or before it answered, and nil for a caller
     * cancelled by then (before the work started or while it ran: work that can't be stopped,
     * an exclusive family turn, may still finish, but its answer reaches no closed screen).
     * Cancelling the caller cancels the work too.
     */
    public func run<T: Sendable>(_ token: Token, _ work: @escaping @Sendable (Owner) async throws -> T) async -> Result<T, Error>? {
        guard !Task.isCancelled, current(token) else { return nil }
        let owner = token.owner
        // On the main actor, as the gate is: checked again as the work starts, since a reset or a cancel can land
        // between scheduling it and its turn, and work that runs then would reach a vault a sign-in replaced.
        let task = Task { () -> Result<T, Error>? in
            guard !Task.isCancelled, self.current(token) else { return nil }
            do { return .success(try await work(owner)) } catch { return .failure(error) }
        }
        let id = UUID()
        running[id] = { task.cancel() }
        let result = await withTaskCancellationHandler { await task.value } onCancel: { task.cancel() }
        running[id] = nil
        return !Task.isCancelled && current(token) ? result : nil
    }

    /*
     * `work`, then `land` with its answer or failure (what it means for the session: shown, cleared,
     * its queue ended), as the session's own work: a caller that stops waiting (a sheet closed
     * mid-sync) never stops what its sync found from landing. Both keep `run`'s session rules (an
     * ended or replaced session lands nothing; `land` checks its session again after each of its own
     * waits, as DriveStore.show does). The caller gets the answer only while it still waits and its
     * session still stands once `land` is done, so a closed screen says, closes and opens nothing, and
     * one whose session was replaced during `land` doesn't move on with the old session's answer.
     * Nothing starts for a caller already cancelled.
     */
    public func publish<T: Sendable>(_ token: Token, _ work: @escaping @Sendable (Owner) async throws -> T,
                                     land: @escaping @MainActor @Sendable (Result<T, Error>) async -> Void) async -> Result<T, Error>? {
        guard !Task.isCancelled else { return nil }
        let owned = Task { @MainActor () -> Result<T, Error>? in
            guard let result = await self.run(token, work) else { return nil }
            await land(result)
            return result
        }
        let result = await owned.value
        return !Task.isCancelled && current(token) ? result : nil
    }

    /*
     * `run` for a screen's action whose answer changes what the screen shows (a dialog closed, a
     * row gone, "sent"): its value only when the work answered with one while its session stood;
     * otherwise dropped, so an ended or replaced session is never taken as success. Its failure is thrown.
     */
    public func answer<T: Sendable>(_ token: Token, _ work: @escaping @Sendable (Owner) async throws -> T?) async throws -> Answered<T> {
        guard let result = await run(token, work), let value = try result.get() else { return .dropped }
        return .answered(value)
    }

    /* `run` for an operation of one step: its session is the one now. */
    public func run<T: Sendable>(_ work: @escaping @Sendable (Owner) async throws -> T) async -> Result<T, Error>? {
        guard let token = begin() else { return nil }
        return await run(token, work)
    }
}

/*
 * Each family item's verdict (its mark and Info lines), keyed by its row, under its family's
 * trust generation: moved by every family sync, clear and rejudge (one family) and by a trust
 * change (all of them, `moved(nil)`). A judgement captured under an older generation never
 * publishes, so a newer verdict can't be overwritten by an older judgement that finished last,
 * and an unchanged row can't keep a verdict its family's trust took back.
 */
/*
 * Overlapping listings of one folder (a tick, a pull, a sync's relist): each is numbered as it
 * starts, and the one begun last is what shows, so an older listing that lands late never puts
 * back older rows (and verdicts keyed to the newer ones).
 */
public struct ListingOrder: Sendable {
    private var started: UInt64 = 0
    private var shown: [String: UInt64] = [:]
    public init() {}

    /* A listing starting now: its number. */
    public mutating func begin() -> UInt64 {
        started += 1
        return started
    }

    /* Whether a listing begun as `ticket` may show for `folder` (its rows or its failure): never one begun before the last shown. */
    public mutating func admits(_ ticket: UInt64, of folder: String) -> Bool {
        guard ticket > shown[folder, default: 0] else { return false }
        shown[folder] = ticket
        return true
    }

    /* What was shown of `folder` was taken away: no listing begun until now shows, only one begun after. */
    public mutating func close(_ folder: String) { shown[folder] = begin() }
}

public struct FamilyVerdictBook: Sendable {
    public struct Trust: Sendable, Equatable {
        let epoch: UInt64
        let generation: UInt64
    }

    private struct Entry: Sendable {
        let node: NodeView
        let verdict: FamilyVerdict
        let groupId: String
    }

    private var rows: [NodeRef: Entry] = [:]
    private var generations: [String: UInt64] = [:]
    private var epoch: UInt64 = 0
    /*
     * The exact row the text editor holds and its own verdict: kept apart from the listing's row, so another device's newer
     * version judged meanwhile never takes the mark off the text on screen. Dropped with its family's trust like any
     * other, and judged again then.
     */
    private var held: (ref: NodeRef, node: NodeView)?
    private var heldEntry: Entry?

    public init() {}

    /* The verdict for this row as it is now; nil when not judged, or judged for another version of it. */
    public func verdict(of ref: NodeRef, node: NodeView) -> FamilyVerdict? {
        if let entry = rows[ref], entry.node == node { return entry.verdict }
        if let held, held.ref == ref, held.node == node { return heldEntry?.verdict }
        return nil
    }

    /* The row the editor shows (nil: none): its verdict is kept for it whatever the listing judges since. */
    public mutating func hold(_ ref: NodeRef?, node: NodeView?) {
        guard let ref, let node else { held = nil; heldEntry = nil; return }
        if let held, held.ref == ref, held.node == node { return }
        held = (ref, node)
        heldEntry = nil
    }

    /* Whether a row holds any verdict (judged once per version of a row). */
    public func judged(_ ref: NodeRef, node: NodeView) -> Bool { verdict(of: ref, node: node) != nil }

    /* The family's trust generation now, for a judgement to publish under. */
    public func capture(_ groupId: String) -> Trust { Trust(epoch: epoch, generation: generations[groupId.lowercased(), default: 0]) }

    /* A family's trust moved (nil: every family's): its verdicts go, and judgements begun before never land. */
    public mutating func moved(_ groupId: String?) {
        if let groupId {
            let id = groupId.lowercased()
            generations[id, default: 0] += 1
            rows = rows.filter { $0.value.groupId != id }
            if heldEntry?.groupId == id { heldEntry = nil }
        } else {
            epoch += 1
            rows = [:]
            heldEntry = nil
        }
    }

    /*
     * A judgement begun under `trust`, published; false, and nothing changed, when the family's
     * trust moved since. A row's judgement for an older version than the one held (two listings
     * overlapping, the older landing last) is dropped: the newer one's mark and lines stand.
     */
    @discardableResult
    public mutating func publish(_ groupId: String, trust: Trust, _ judged: [(ref: NodeRef, node: NodeView, verdict: FamilyVerdict)]) -> Bool {
        guard trust == capture(groupId) else { return false }
        for row in judged {
            let entry = Entry(node: row.node, verdict: row.verdict, groupId: groupId.lowercased())
            // The editor's own row keeps its verdict, older than the listing's or not.
            if let held, held.ref == row.ref, held.node == row.node { heldEntry = entry }
            if let newest = rows[row.ref]?.node, row.node.isOlder(than: newest) { continue }
            rows[row.ref] = entry
        }
        return true
    }


    /*
     * Whether a family sync's outcome moves its trust generation: anything it found does, but no
     * answer at all says nothing new, and what was judged before stays on screen (read only).
     */
    public static func moves(after state: FamilyState) -> Bool {
        !state.unanswered
    }

    /*
     * What a screen that judges family rows as it shows them (search's results) judges again on: each row as it is now
     * (a new version, a rename or a re-key keeps its id) and its family's trust generation (a sync, a check or a contact
     * change drops the verdicts). Keyed on ids alone, a row whose verdict was dropped kept no mark until the ids changed.
     */
    public struct MarksKey: Equatable, Sendable {
        let rows: [NodeView]
        let trust: [Trust]
    }

    public func marksKey(_ nodes: [NodeView], groupOf: (NodeView) -> String?) -> MarksKey {
        MarksKey(rows: nodes, trust: nodes.map { capture(groupOf($0) ?? "") })
    }

    /* A session ended: nothing of it stays, and nothing begun in it lands. */
    public mutating func reset() {
        epoch += 1
        rows = [:]
        held = nil
        heldEntry = nil
    }
}

/*
 * Whether a family folder's listing that was out may land: each family's clears (a removal, a
 * fork, a refusal, a guard that couldn't be stored) are counted, and a listing begun before one,
 * or answering while the family isn't open (accepted, or still shown read only with no answer),
 * is dropped rather than undoing the clear. A folder of no family always lands.
 */
public struct FamilyListings: Sendable {
    public struct Mark: Sendable, Equatable {
        let groupId: String?
        let clears: UInt64
    }

    private var clears: [String: UInt64] = [:]

    public init() {}

    public func mark(_ groupId: String?) -> Mark { Mark(groupId: groupId?.lowercased(), clears: groupId.map { clears[$0.lowercased(), default: 0] } ?? 0) }

    public mutating func cleared(_ groupId: String) { clears[groupId.lowercased(), default: 0] += 1 }

    /* `admits` against the families' states as shown, by the mark's own family. */
    public func admits(_ mark: Mark, states: [String: FamilyState]) -> Bool {
        let state = mark.groupId.flatMap { id in states[id] ?? states.first { $0.key.lowercased() == id }?.value }
        return admits(mark, state: state)
    }

    public func admits(_ mark: Mark, state: FamilyState?) -> Bool {
        guard let groupId = mark.groupId else { return true }
        guard clears[groupId, default: 0] == mark.clears else { return false }
        switch state {
        case .accepted: return true
        case .failed: return state?.unanswered == true
        default: return false
        }
    }
}

/*
 * The family folders whose own listing was answered with a no: HushOS's 403 or 404, or an answer this app can't place. Their
 * rows go from the screen, theirs alone, until a listing comes. No answer leaves a folder as it is: open, or closed by the no
 * before it, and then nothing this phone still holds of it is drawn there.
 */
public struct RefusedFolders: Sendable {
    private var ids: Set<String> = []

    public init() {}

    /* Whether `folder` is closed, now that listing it failed with `error`. */
    public mutating func closes(_ folder: String, after error: Error) -> Bool {
        if !FamilySync.transient(error) { ids.insert(folder.lowercased()) }
        return ids.contains(folder.lowercased())
    }

    public mutating func listed(_ folder: String) { ids.remove(folder.lowercased()) }
}

/*
 * What the screens make of a families' list that didn't come. Refused, by HushOS or with an answer this app can't place, it
 * closes every family open here, as its own check would, with why; nothing of a family goes from this phone for it, and none
 * is let go of. The next list that comes has each checked, which opens it again. No answer changes nothing.
 */
public struct FamilyListFailure: Sendable {
    /* The list was answered with a no. */
    public let refused: Bool
    /* The server has no families. */
    public let unserved: Bool
    /* The families that close, and as what. */
    public let closed: [String: FamilyState]

    /* `served`: whether the server has listed families in this session, nil before it said. */
    public init(_ error: Error, served: Bool?, states: [String: FamilyState]) {
        let cause = FamilySync.cause(of: error)
        refused = cause == .refusal || cause == .outdated
        // A server without families says so (501). One from before them has no such route, and its bare 404 counts only
        // where no family was heard of: in front of a server that has them it is somebody else's.
        let status = (error as? GroupsAPIError)?.status
        unserved = (status == 404 || status == 501) && (refused || served != true && states.isEmpty)
        closed = refused ? states.filter { !FamilyReleases.letsGo($0.value) }.mapValues { _ in .failed(FamilyWords.error(error), cause) } : [:]
    }

    /* Whether the list is asked for by itself again: always, but of a server that has no families, and had none open here. */
    public static func asksAgain(served: Bool?, states: [String: FamilyState]) -> Bool { served != false || !states.isEmpty }
}

/*
 * The families being checked now, each once at a time. One that was closed while its check was out gets nothing from it any more:
 * asked about since, it is checked again as that ends.
 */
public struct FamilyChecks: Sendable {
    private var running: Set<String> = []
    private var after: Set<String> = []

    public init() {}

    public func contains(_ groupId: String) -> Bool { running.contains(groupId) }

    /* Whether a check of it may begin; `shown`: its state on the screens. */
    public mutating func begins(_ groupId: String, shown: FamilyState?) -> Bool {
        if running.insert(groupId).inserted { return true }
        if Self.closed(shown) { after.insert(groupId) }
        return false
    }

    /* A check of it ended; whether it is checked again, by the list as it is then. */
    public mutating func ends(_ groupId: String, shown: FamilyState?) -> Bool {
        running.remove(groupId)
        return after.remove(groupId) != nil && Self.closed(shown)
    }

    private static func closed(_ state: FamilyState?) -> Bool {
        guard let state, case .failed = state else { return false }
        return FamilyReleases.letsGo(state)
    }
}
