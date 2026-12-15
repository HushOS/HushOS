import Foundation

/*
 * The key epoch a new node is made at, without a round trip where none is needed.
 *
 * - This account's own drive is personal. The server takes any epoch from 1 to LOW_EPOCH_MAX there, raising its counter to
 *   cover it (packages/db's epochWasAllocated), and when asked hands out 1 to the owner and editors alike (allocateKeyEpochs).
 *   So a new node there is made at 1, as the answer always said, and nothing is asked. The epoch is in the node's key context
 *   with its own id, so two nodes may share it; the next rotation over them draws its target above the counter and re-keys them.
 * - A family folder hands out its counter's next values, which the server holds a new node to. Those are drawn a few at a time
 *   (`EpochPools`) and kept for a short while, so a folder or an upload there usually waits for none.
 * - Anything else (a share received, whose drive may be a family's) asks for one, as before.
 */
extension Vault {
    func newNodeEpoch(in workspaceId: String, family: Bool) async throws -> UInt64 {
        if !family, workspaceId.lowercased() == (try await loadWorkspace()).workspaceId.lowercased() { return 1 }
        guard family else { return try await api.allocateEpochs(workspaceId: workspaceId, count: 1).from }
        if let epoch = epochPools.take(workspaceId, above: highestEpoch(in: workspaceId)) {
            if !epochPools.holds(workspaceId) { drawEpochs(for: workspaceId) }
            return epoch
        }
        let range = try await api.allocateEpochs(workspaceId: workspaceId, count: EpochPools.size)
        if range.to > range.from { epochPools.keep(workspaceId, from: range.from + 1, to: range.to) }
        return range.from
    }

    /*
     * Draws a family folder's next few epochs behind the screens (a writable family folder opened, or its pool used up), so
     * the next new folder or upload there asks for none. Through the family's write gate like any write to it: nothing is
     * drawn for a folder this device may not write in now, and a refusal says nothing.
     */
    public func drawEpochs(forFolder folderId: String) {
        guard let workspaceId = opened[folderId]?.node.workspaceId, isFamilyWorkspace(workspaceId) else { return }
        drawEpochs(for: workspaceId)
    }

    func drawEpochs(for workspaceId: String) {
        let key = workspaceId.lowercased()
        guard !epochPools.holds(workspaceId), !drawingEpochs.contains(key) else { return }
        drawingEpochs.insert(key)
        Task {
            defer { drawingEpochs.remove(key) }
            try? await WriteIntent.$entry.withValue(WriteEntry()) {
                guard try familyTarget(workspaceId) else { return }
                let range = try await api.allocateEpochs(workspaceId: workspaceId, count: EpochPools.size)
                epochPools.keep(workspaceId, from: range.from, to: range.to)
            }
        }
    }

    /* The highest key epoch this vault holds a row of the workspace at: a pooled epoch at or below it may predate a key change. */
    private func highestEpoch(in workspaceId: String) -> UInt64 {
        opened.values(in: workspaceId).values.map(\.node.keyEpoch).max() ?? 0
    }
}

/*
 * Family folders' epochs drawn ahead, by workspace. One is handed out only while it is fresher than every epoch seen in the
 * folder since, and within `keptFor` of its draw: a key change drawn meanwhile takes a target above it, and a node made below
 * that target would be walked again. Each epoch is handed out once; the server only ever sees each at most once from here.
 */
struct EpochPools {
    static let size = 4
    static let keptFor: Duration = .seconds(60)

    private struct Pool { var next: UInt64; let last: UInt64; let drawn: ContinuousClock.Instant }
    private var pools: [String: Pool] = [:]
    private let clock = ContinuousClock()

    mutating func keep(_ workspaceId: String, from: UInt64, to: UInt64) {
        guard from <= to else { return }
        let key = workspaceId.lowercased()
        // A later draw is above an earlier one: the earlier one's rest goes.
        if let held = pools[key], held.last >= to { return }
        pools[key] = Pool(next: from, last: to, drawn: clock.now)
    }

    /* The next epoch above `seen`, or nil (the pool gone, used up, stale or too old). */
    mutating func take(_ workspaceId: String, above seen: UInt64) -> UInt64? {
        let key = workspaceId.lowercased()
        guard var pool = pools[key] else { return nil }
        pools[key] = nil
        guard clock.now - pool.drawn < Self.keptFor else { return nil }
        pool.next = max(pool.next, seen + 1)
        guard pool.next <= pool.last else { return nil }
        let epoch = pool.next
        pool.next += 1
        if pool.next <= pool.last { pools[key] = pool }
        return epoch
    }

    /* Whether an epoch is waiting for the workspace. */
    func holds(_ workspaceId: String) -> Bool {
        guard let pool = pools[workspaceId.lowercased()] else { return false }
        return pool.next <= pool.last && clock.now - pool.drawn < Self.keptFor
    }
}
