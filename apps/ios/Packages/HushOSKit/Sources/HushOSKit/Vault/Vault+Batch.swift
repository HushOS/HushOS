import Foundation
import HushOSClient
import HushOSCore

/*
 * The catalogue's rows opened in batches across cores (docs/fast-open-design.md, rules 4 and 6): one call into the core
 * (`openBatch`) opens a batch of the crate's rows, each after the row it is under and siblings at once, as the per-row path
 * (`open`) would one at a time; this file decides what goes in and files what comes out, in one pass on the actor. Every
 * guard of the per-row path stays where it was: which rows are read and at which change, the stale and unread rows, the
 * envelope suite, ids a family row holds, and the keys rows open under (`parentKey`, `keepPreviousKey`). The batch only opens.
 *
 * What the screens wait for (`openWanted`) opens on the actor, on every performance core. Everything else, the whole tree
 * behind it, is decoded and opened away from the actor at utility priority on two cores: a launch doesn't cost battery and
 * heat, and a folder opened meanwhile reaches the crate (`want`) and goes ahead of the next batch.
 */
enum OpenCores {
    /* Threads a batch the screens wait for may use: the performance cores, or every core where they aren't told apart. */
    static let wanted: UInt32 = {
        var count: Int32 = 0
        var size = MemoryLayout<Int32>.size
        if sysctlbyname("hw.perflevel0.logicalcpu", &count, &size, nil, 0) == 0, count > 0 { return UInt32(count) }
        return UInt32(max(1, ProcessInfo.processInfo.activeProcessorCount))
    }()

    /* Threads the background batches use, the caller's own included. */
    static let background: UInt32 = 2

    /* Fewer rows than this open on the actor whatever they are: the hop away costs more than it saves. */
    static let awayFrom = 64
}

extension Vault {
    /* What becomes of each row the crate named, decided on the actor before the batch opens; filed in this order. */
    enum RowPlan: Equatable, Sendable {
        /* Held at a later change (this device's write): kept. */
        case keep
        /* Not readable at the change named, or its body doesn't decode: an older copy stops answering. */
        case unread
        /* Not this drive's row. */
        case elsewhere
        /* An envelope format this app doesn't read. */
        case laterFormat
        /* Its id is a family row's: refused (`admitId`). */
        case collides
        /* Opened by the batch, at this place in it. */
        case batch(Int)
    }

    struct CataloguePlan: Equatable, Sendable {
        var rows: [RowPlan]
        var batch: OpenBatch
    }

    /*
     * Opens the rows the crate names, each as the change it names, and returns what didn't open; nil when the disk didn't
     * answer (none was tried).
     * - One this vault already holds at a later change (a write of this device's the mirror hasn't caught up with) is kept.
     * - One that can't be read at that change (the mirror holds a newer one by now, or its body doesn't decode) doesn't
     *   open, and an older copy of it stops answering for it.
     */
    func openCatalogueRows(_ rows: [OpenRow], from mirror: Mirror, in workspaceId: String) async throws -> [String]? {
        // One read for them all: a build opens every row, and a query each was ten thousand of them.
        guard let bodies = mirror.bodies(workspaceId, rows.map(\.id)) else { return nil }
        let wanted = openWanted
        openWanted = false
        let away = !wanted && rows.count >= openAwayFrom
        let nodes = away ? try await Self.away { Self.decoded(rows, bodies) } : Self.decoded(rows, bodies)
        let parallelism = away ? OpenCores.background : OpenCores.wanted
        // A family's rows open through its ledger alone: never batched (the catalogue is the own drive's, so never met).
        guard !isFamilyWorkspace(workspaceId), var plan = plan(rows, nodes, in: workspaceId, parallelism: parallelism) else {
            return fileOneAtATime(rows, nodes, in: workspaceId)
        }
        // A batch the core refuses whole (nothing a row carries should make it) opens row by row, as before batches: one row's
        // trouble never fails the rest.
        var outcomes: [BatchOutcome]
        if away {
            let batch = plan.batch
            guard let opened = try? await Self.away({ try openBatch(batch: batch) }) else {
                if let ended = sessionEnded() { throw ended }
                return fileOneAtATime(rows, nodes, in: workspaceId)
            }
            outcomes = opened
            if let whileOpeningAway { await whileOpeningAway() }
            // Signed out here, or a 401 anywhere, while they opened: nothing of it is filed under it.
            if let ended = sessionEnded() { throw ended }
            // The actor's other callers ran meanwhile: a listing may have opened one of these rows, or a folder above them.
            // Filed only as opened under what the vault holds now: otherwise opened again here, never under keys since replaced.
            guard let again = self.plan(rows, nodes, in: workspaceId, parallelism: parallelism) else {
                return fileOneAtATime(rows, nodes, in: workspaceId)
            }
            if again != plan {
                plan = again
                guard let opened = try? openBatch(batch: plan.batch) else { return fileOneAtATime(rows, nodes, in: workspaceId) }
                outcomes = opened
            }
        } else {
            guard let opened = try? openBatch(batch: plan.batch) else { return fileOneAtATime(rows, nodes, in: workspaceId) }
            outcomes = opened
        }
        return file(rows, nodes, plan, outcomes, in: workspaceId)
    }

    /* Each body as the crate named it, decoded; nil for one the mirror holds at another change, or that doesn't decode. */
    nonisolated static func decoded(_ rows: [OpenRow], _ bodies: [String: (changeSeq: UInt64, body: Data?)]) -> [NodeView?] {
        let decoder = JSONDecoder()
        return rows.map { wanted in
            guard let held = bodies[wanted.id], held.changeSeq == wanted.changeSeq else { return nil }
            return held.body.flatMap { try? decoder.decode(NodeView.self, from: $0) }
        }
    }

    /* `work` on a utility queue, the actor free meanwhile: the core's threads for it start at that priority too. */
    static func away<T: Sendable>(_ work: @escaping @Sendable () throws -> T) async throws -> T {
        try await withCheckedThrowingContinuation { continuation in
            DispatchQueue.global(qos: .utility).async { continuation.resume(with: Result { try work() }) }
        }
    }

    /*
     * What becomes of each row, as `openRows`, `file` and `open` decide it one at a time, and the batch for those that open:
     * each row's parent key is what `parentKey` would find when its turn came, an earlier row of the batch or what the vault
     * holds. Nil when the batch can't say it (one row named twice): then they open one at a time.
     */
    func plan(_ rows: [OpenRow], _ nodes: [NodeView?], in workspaceId: String, parallelism: UInt32) -> CataloguePlan? {
        let shown = shownWorkspace?.workspaceId.lowercased()
        var plans: [RowPlan] = []
        plans.reserveCapacity(rows.count)
        var batchRows: [BatchRow] = []
        var held = HeldTable()
        var inBatch: [NodeRef: Int] = [:]
        for (wanted, node) in zip(rows, nodes) {
            let ref = NodeRef(workspaceId: workspaceId, nodeId: wanted.id)
            if let have = opened[ref]?.node.changeSeq, have >= 0, UInt64(have) > wanted.changeSeq {
                plans.append(.keep)
                continue
            }
            guard let node else {
                plans.append(.unread)
                continue
            }
            guard let shown, node.workspaceId.lowercased() == shown else {
                plans.append(.elsewhere)
                continue
            }
            if (try? node.checkEnvelopeSuite()) == nil {
                plans.append(.laterFormat)
                continue
            }
            if collides(node) {
                plans.append(.collides)
                continue
            }
            guard inBatch[node.ref] == nil else { return nil }
            let parentId = node.parentId ?? node.workspaceId
            let parent: BatchParent
            if parentId == node.workspaceId {
                parent = .workspace
            } else {
                let parentRef = NodeRef(workspaceId: node.workspaceId, nodeId: parentId)
                if let index = inBatch[parentRef] {
                    parent = .row(index: UInt32(index))
                } else {
                    parent = .held(index: held.index(of: parentRef, key: nodeKeys[parentRef], rotation: rotatedKeys[parentRef]))
                }
            }
            var version: BatchVersion?
            if let current = node.currentVersion, current.plaintextSize.flatMap({ UInt64($0) }) == nil {
                version = BatchVersion(versionId: current.id, objectId: current.objectId, suite: current.contentSuite,
                                       envelope: current.contentKeyEnvelope, rowSize: nil)
            }
            var previous: BatchPrevious?
            if let envelope = node.prevKeyEnvelope, let epoch = node.prevKeyEpoch, let parentEpoch = node.prevParentKeyEpoch {
                previous = BatchPrevious(envelope: envelope, keyEpoch: epoch, parentKeyEpoch: parentEpoch)
            }
            let key = nodeKeys[node.ref], rotation = rotatedKeys[node.ref]
            let own = key == nil && rotation == nil ? nil : held.index(of: node.ref, key: key, rotation: rotation)
            inBatch[node.ref] = batchRows.count
            plans.append(.batch(batchRows.count))
            batchRows.append(BatchRow(
                workspaceId: node.workspaceId, nodeId: node.id, parentId: node.parentId, folder: node.isFolder,
                keyEpoch: node.keyEpoch, parentKeyEpoch: node.parentKeyEpoch, keyEnvelope: node.keyEnvelope,
                metadataVersion: node.metadataVersion, metadataEnvelope: node.metadataEnvelope, version: version,
                previous: previous, parent: parent, held: own
            ))
        }
        // `keepPreviousKey`: a rotation held at a folder's epoch stays only while the server's workspace is the one shown.
        let confirmed = workspace?.workspaceId.lowercased() == workspaceId.lowercased()
        let batch = OpenBatch(workspaceKey: topParentKey, held: held.entries, rows: batchRows,
                              previousKeys: .rotation(confirmed: confirmed), parallelism: parallelism)
        return CataloguePlan(rows: plans, batch: batch)
    }

    /* What the vault holds for a node, as `parentKey` reads it: its key and a rotation's key from before, once each. */
    struct HeldTable {
        var entries: [HeldKeys] = []
        private var at: [NodeRef: UInt32] = [:]

        mutating func index(of ref: NodeRef, key: Data?, rotation: RotatedKey?) -> UInt32 {
            if let index = at[ref] { return index }
            let held = rotation.map { HeldRotation(epoch: $0.epoch, previousEpoch: $0.previousEpoch, key: $0.previousKey) }
            entries.append(HeldKeys(key: key, rotation: held, previous: nil))
            at[ref] = UInt32(entries.count - 1)
            return UInt32(entries.count - 1)
        }
    }

    /* `admitId`'s refusal, without what it marks: an own row whose id a family's row holds here. */
    private func collides(_ node: NodeView) -> Bool {
        let others = opened.workspaces(holding: node.id).union(nodeKeys.workspaces(holding: node.id)).subtracting([node.workspaceId.lowercased()])
        return others.contains { isFamilyWorkspace($0) }
    }

    /* What the batch opened, filed in the crate's order in one pass, as `file` and `open` file a row. Returns what didn't open. */
    private func file(_ rows: [OpenRow], _ nodes: [NodeView?], _ plan: CataloguePlan, _ outcomes: [BatchOutcome], in workspaceId: String) -> [String] {
        var failed: [String] = []
        var filed: [NodeView] = []
        defer { rememberParents(filed) }
        for ((wanted, node), step) in zip(zip(rows, nodes), plan.rows) {
            let ref = NodeRef(workspaceId: workspaceId, nodeId: wanted.id)
            switch step {
            case .keep:
                continue
            case .unread:
                opened[ref] = nil
                failed.append(wanted.id)
            case .elsewhere:
                failed.append(wanted.id)
            case .laterFormat:
                guard let node else { continue }
                opened[node.ref] = nil
                catalogueClosed[node.ref] = node
                failed.append(wanted.id)
            case .collides:
                guard let node else { continue }
                opened[node.ref] = nil
                // Marks the id as `open` would: nothing answers for it by id alone this session.
                try? admitId(node, family: false)
                failed.append(wanted.id)
            case .batch(let index):
                guard let node else { continue }
                opened[node.ref] = nil
                switch outcomes[index] {
                case .failed:
                    catalogueClosed[node.ref] = node
                    failed.append(wanted.id)
                case let .opened(key, metadata, contentSize, previous):
                    keepOpened(node, key: key, metadata: metadata, contentSize: contentSize, previous: previous)
                    filed.append(node)
                }
            }
        }
        return failed
    }

    /* A row the batch opened, kept as `open` keeps one of the own drive's: its key, its key from before, the row. */
    private func keepOpened(_ node: NodeView, key: Data, metadata: NodeMetadata, contentSize: UInt64?, previous: PreviousAfter) {
        if let held = opened[node.ref], node.isOlder(than: held.node) { return }
        nodeKeys[node.ref] = key
        switch previous {
        case .unchanged: break
        case .cleared: rotatedKeys[node.ref] = nil
        case let .set(epoch, previousEpoch, before):
            rotatedKeys[node.ref] = RotatedKey(root: node.id, epoch: epoch, previousEpoch: previousEpoch, previousKey: before)
        }
        let plaintextSize = node.currentVersion?.plaintextSize.flatMap { UInt64($0) }
        opened[node.ref] = Opened(node: node, metadata: metadata, contentSize: node.currentVersion == nil ? nil : plaintextSize ?? contentSize)
        ledgerOpened.remove(node.ref)
        catalogueClosed[node.ref] = nil
        removedRows.remove(node.ref)
    }

    /* The rows one at a time, as before batches: what a batch can't say. */
    private func fileOneAtATime(_ rows: [OpenRow], _ nodes: [NodeView?], in workspaceId: String) -> [String] {
        var failed: [String] = []
        var filed: [NodeView] = []
        defer { rememberParents(filed) }
        for (wanted, node) in zip(rows, nodes) {
            let ref = NodeRef(workspaceId: workspaceId, nodeId: wanted.id)
            if let have = opened[ref]?.node.changeSeq, have >= 0, UInt64(have) > wanted.changeSeq { continue }
            guard let node else {
                opened[ref] = nil
                failed.append(wanted.id)
                continue
            }
            if fileOne(node) { filed.append(node) } else { failed.append(wanted.id) }
        }
        return failed
    }

    /* Opens a row for the catalogue; false when it doesn't open, and it is kept as that (`catalogueClosed`). Its folder is the caller's to remember. */
    private func fileOne(_ row: NodeView) -> Bool {
        guard let ws = shownWorkspace?.workspaceId.lowercased(), row.workspaceId.lowercased() == ws else { return false }
        opened[row.ref] = nil
        do { _ = try open(row) } catch {
            if error is IdCollision { return false }
            catalogueClosed[row.ref] = row
            return false
        }
        return true
    }
}

extension Opened {
    /* A row the batch opened, with the size its version's envelope gave (`contentSize(of:nodeKey:)` one at a time). */
    init(node: NodeView, metadata: NodeMetadata, contentSize: UInt64?) {
        self.node = node
        self.metadata = metadata
        self.contentSize = contentSize
    }
}
