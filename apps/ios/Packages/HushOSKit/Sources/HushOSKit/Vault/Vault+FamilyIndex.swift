import Foundation
import HushOSClient

/*
 * Family folders in search and Recent, as the web's area catalogues have them: each family folder
 * whose keys opened after an accepted sync gets an index of its rows, opened through the area ledger
 * (never under a key from the personal path). Which pages to ask for, what to write to this phone and
 * what to open is the shared crate's to say (crates/hushos-client, `Feed`), one of them for each
 * folder; the rows it keeps are in the mirror beside the own drive's, so the next launch asks only for
 * what changed. Nothing of that copy is shown by itself: a folder's rows are opened, and answered,
 * once the server's feed was read to its end after the family's own check. A family let go of takes
 * its index with it (`forgetWorkspaces`), and so does a folder the caller no longer names.
 */
struct AreaIndex: Sendable {
    /* Replaced when the index is dropped: a pull that began before it files nothing after it. */
    let token = UUID()
    let feed: HushOSClient.Feed
    /* Read to its head at least once: until then what it doesn't hold is no news. */
    var pulled = false
    /* The rows this index filed, lowercased: live or not, they are answered only while their row is held from the ledger. */
    var ids: Set<String> = []
    /* Rows that didn't open when they came (their folder not opened yet, a key the ledger holds back): tried again at each pull. */
    var waiting: [String: NodeView] = [:]
    /* What pulls changed and no `indexFamilyAreas` returned yet: a kept copy's look pulls this feed too. */
    var untold: Set<String> = []
    /* When the last pull that read it whole, to its head, began asking: what the folder held before then is in here. */
    var asked: ContinuousClock.Instant?
}

/* What a session of a family folder's feed came to: its report, the rows it handed to open in order, what it heard deleted, and where the copy stands. */
private struct AreaReading {
    var report: SyncReport
    var handed: [OpenRow]
    var deleted: Set<String>
    var at: MirrorState
}

extension Vault {
    /*
     * Indexes these family folders (route 25's workspaces of the accepted families), pulling each one's
     * feed from where its index stands; folders not named any more are dropped. Returns the ids that
     * came, changed or went since it last said so: none, and what the screens show stands. A folder
     * whose pull fails keeps what it had and is asked again next time.
     */
    @discardableResult
    public func indexFamilyAreas(_ workspaceIds: [String]) async -> Set<String> {
        let wanted = Set(workspaceIds.map { $0.lowercased() }.filter { isFamilyWorkspace($0) })
        for gone in areaIndexes.keys where !wanted.contains(gone) { areaIndexes[gone] = nil }
        var touched: Set<String> = []
        for workspaceId in wanted.sorted() {
            _ = try? await pullArea(workspaceId)
            touched.formUnion(areaIndexes[workspaceId]?.untold ?? [])
            areaIndexes[workspaceId]?.untold = []
        }
        return touched
    }

    /*
     * Whether each of these family folders was read to its feed's head by a pass that asked after `since`, and none of them
     * holds `id` as a row that didn't open: an item not found then isn't in them.
     */
    public func areasRead(_ workspaceIds: [String], since: ContinuousClock.Instant, for id: String) -> Bool {
        workspaceIds.map { $0.lowercased() }.allSatisfy { workspaceId in
            guard isFamilyWorkspace(workspaceId), let index = areaIndexes[workspaceId], let asked = index.asked else { return false }
            return asked >= since && index.waiting[id.lowercased()] == nil
        }
    }

    /*
     * One family folder's feed pulled to its head and filed into its index, one pull of it at a time. A first one goes through
     * this phone's copy before the server is asked: nothing of it is opened then, since a row kept from an earlier launch may
     * be a renamed, moved or deleted one, under a key replaced since. All of them are opened after the head, in an order made then.
     */
    @discardableResult
    func pullArea(_ workspaceId: String) async throws -> Set<String> {
        await takeAreaTurn(workspaceId)
        defer { releaseAreaTurn(workspaceId) }
        guard let mirror = areaMirror(), let letGoes = mirror.letGoes(of: workspaceId) else {
            throw DriveAPIError.transport("HushOS couldn't read this phone's copy of your drive. Try again.")
        }
        guard isFamilyWorkspace(workspaceId) else { return [] }
        if areaIndexes[workspaceId] == nil { areaIndexes[workspaceId] = AreaIndex(feed: HushOSClient.Feed(workspaceId: workspaceId)) }
        guard let start = areaIndexes[workspaceId] else { return [] }
        let asked = ContinuousClock.now
        let (token, feed) = (start.token, start.feed)
        // Before anything is asked: the rows are marked for the next launch only under the very check they were read after.
        let check = acceptedCheck(of: workspaceId)
        // The first read of the whole feed only: what a pull brings later is a few rows.
        let building = start.pulled ? nil : FamilyMarks.marks.beginInterval("Build family index", id: FamilyMarks.marks.makeSignpostID())
        var built = "failed"
        defer { if let building { FamilyMarks.marks.endInterval("Build family index", building, "\(built, privacy: .public)") } }
        feed.reopen(ids: start.waiting.values.map(\.id))
        var touched: Set<String> = []
        while true {
            guard let read = try await readArea(workspaceId, token, from: feed, mirror, letGoes) else { return [] }
            touched.formUnion(drop(read, of: workspaceId))
            guard read.report.reachedHead else {
                feed.reopen(ids: read.handed.map(\.id))
                if let failure = read.report.failure { throw Self.error(of: failure, thrown: nil) }
                continue
            }
            if building != nil { FamilyMarks.marks.emitEvent("Family feed read", "\(read.handed.count) rows to open") }
            let opened = try openArea(read.handed, of: workspaceId, from: feed, mirror)
            touched.formUnion(opened.touched)
            guard let index = areaIndexes[workspaceId] else { return [] }
            areaIndexes[workspaceId]?.pulled = true
            if opened.whole { areaIndexes[workspaceId]?.asked = asked }
            built = "\(index.ids.count) rows, \(index.waiting.count) waiting"
            // What the next launch may draw from this copy before it asks: only under a top folder that opened.
            if let check, check == acceptedCheck(of: workspaceId), index.ids.contains(where: { id in
                index.waiting[id] == nil && trustedRow(NodeRef(workspaceId: workspaceId, nodeId: id)).map { $0.node.parentId == nil } == true
            }) { _ = copySession.whileOpen { mirror.confirm(workspaceId, at: read.at, letGoes: letGoes) } }
            return touched
        }
    }

    /*
     * One session of the crate's feed, step by step; nil when the index was dropped meanwhile (its family let go of, the
     * folder no longer named). Ended without a report, it is given up: what it kept stays, what it handed is handed again.
     */
    private func readArea(_ workspaceId: String, _ token: UUID, from feed: HushOSClient.Feed, _ mirror: Mirror, _ letGoes: Int) async throws -> AreaReading? {
        var handed: [OpenRow] = []
        var deleted: Set<String> = []
        var at = MirrorState(generation: 0, cursor: 0, whole: false, fillingFrom: nil)
        var ended = false
        defer {
            if !ended {
                feed.cancel()
                feed.reopen(ids: handed.map(\.id))
            }
        }
        let decoder = JSONDecoder()
        var step = try feed.begin()
        while true {
            guard areaIndexes[workspaceId]?.token == token, isFamilyWorkspace(workspaceId) else { return nil }
            switch step {
            case .readState:
                let state = mirror.state(workspaceId)
                if let state { at = state }
                step = try feed.answer(answer: state.map { .state($0) } ?? .failed(.storage))
            case .ask(let since, let limit):
                let body = try await api.changesBody(workspaceId: workspaceId, since: since, limit: min(limit, UInt32(clamping: feedPage)))
                guard areaIndexes[workspaceId]?.token == token else { return nil }
                // Read as this app reads it before any of it is kept: a row it can't read would stand at the cursor and never come again.
                guard let page = try? decoder.decode(ChangeFeed.self, from: Data(body.utf8)) else {
                    step = try feed.answer(answer: .failed(.malformed))
                    continue
                }
                heard(kept: page.kept, replaced: page.replaced, head: page.head, of: workspaceId)
                deleted.formUnion(page.changes.lazy.filter { $0.kind == "tombstone" }.compactMap { $0.nodeId?.lowercased() })
                step = try feed.answer(answer: .page(body))
            case .commit(let batch):
                // Under the copies' lock while the session stands, as the own drive's: an account's end comes before or after it.
                guard let committed = copySession.whileOpen({ mirror.commit(workspaceId, batch, letGoes: letGoes) }) else { throw CancellationError() }
                switch committed {
                case .committed:
                    at = batch.next
                    step = try feed.answer(answer: .committed)
                case .moved: step = try feed.answer(answer: .moved)
                case .failed: step = try feed.answer(answer: .failed(.storage))
                // Let go of by another process: what it asked for before that is never kept, and the next pull asks again.
                case .letGo: return nil
                }
            case .readRows:
                let read = mirror.shapes(workspaceId, recent: 0)
                if let read { at = read.state }
                step = try feed.answer(answer: read.map { .rows(state: $0.state, rows: $0.rows) } ?? .failed(.storage))
            case .open(let rows):
                handed += rows
                step = try feed.answer(answer: .opened(failed: []))
            case .finished(let report):
                ended = true
                return AreaReading(report: report, handed: handed, deleted: deleted, at: at)
            }
        }
    }

    /* What a session says went, or can't be placed as it is now, let go of; every id that changed. */
    private func drop(_ read: AreaReading, of workspaceId: String) -> Set<String> {
        guard var index = areaIndexes[workspaceId] else { return [] }
        var touched: Set<String> = []
        func letGo(_ id: String) {
            index.ids.remove(id)
            index.waiting[id] = nil
            touched.insert(id)
        }
        for change in read.report.changes {
            let id = change.id.lowercased()
            let ref = NodeRef(workspaceId: workspaceId, nodeId: id)
            let held = opened[ref]?.node.changeSeq.map { UInt64(clamping: $0) }
            guard let now = change.now else {
                // Left out by a refill, which names no deletion: one changed after where the feed stands (a write landing
                // meanwhile) can't be judged by that yet, and the next pull brings it.
                if !read.deleted.contains(id) {
                    if let held, held > read.at.cursor { continue }
                    remove(ref)
                    omittedRows.insert(ref)
                }
                letGo(id)
                continue
            }
            // In a folder that is gone or not here, and what is held says where it was before.
            if now.standing == .gone || now.standing == .waiting, held != now.changeSeq { letGo(id) }
            touched.insert(id)
        }
        for id in read.deleted {
            let ref = NodeRef(workspaceId: workspaceId, nodeId: id)
            letGo(id)
            remove(ref)
            omittedRows.remove(ref)
        }
        index.untold.formUnion(touched)
        areaIndexes[workspaceId] = index
        return touched
    }

    /*
     * The rows a session handed, each after its folder, opened through the ledger from this phone's copy: one that won't open
     * (no key for its folder yet) waits. Every id that changed by it: a row that didn't open is one too, as the row it
     * replaces is no longer answered (`familyIndexed`). `whole`: the copy still had each as it was handed.
     */
    private func openArea(_ rows: [OpenRow], of workspaceId: String, from feed: HushOSClient.Feed, _ mirror: Mirror) throws -> (touched: Set<String>, whole: Bool) {
        guard var index = areaIndexes[workspaceId] else { return ([], false) }
        guard let bodies = rows.isEmpty ? [:] : mirror.bodies(workspaceId, rows.map(\.id)) else {
            feed.reopen(ids: rows.map(\.id))
            throw DriveAPIError.transport("HushOS couldn't read this phone's copy of your drive. Try again.")
        }
        let decoder = JSONDecoder()
        var touched: Set<String> = []
        var whole = true
        for row in rows {
            guard let kept = bodies[row.id], kept.changeSeq == row.changeSeq, let body = kept.body, let node = try? decoder.decode(NodeView.self, from: body) else {
                // Another process has moved it on: this one's next pull brings it as it is then.
                feed.reopen(ids: [row.id])
                whole = false
                continue
            }
            let id = row.id.lowercased()
            let waited = index.waiting.removeValue(forKey: id)
            do {
                _ = try open(node)
                omittedRows.remove(node.ref)
                index.ids.insert(id)
                touched.insert(id)
            } catch {
                index.waiting[id] = node
                if waited != node { touched.insert(id) }
            }
        }
        index.untold.formUnion(touched)
        areaIndexes[workspaceId] = index
        return (touched, whole)
    }

    /* The mirror the family folders are kept in; with none on this phone (its disk refused it), one in memory for the run. */
    private func areaMirror() -> Mirror? {
        if let mirror { return mirror }
        if areaMemory == nil { areaMemory = Mirror(path: ":memory:") }
        return areaMemory
    }

    private func takeAreaTurn(_ workspaceId: String) async {
        guard areaTurns[workspaceId] != nil else { return areaTurns[workspaceId] = [] }
        await withCheckedContinuation { areaTurns[workspaceId]?.append($0) }
    }

    private func releaseAreaTurn(_ workspaceId: String) {
        if areaTurns[workspaceId]?.isEmpty == false { areaTurns[workspaceId]?.removeFirst().resume() } else { areaTurns[workspaceId] = nil }
    }

    /*
     * A family's check ended: accepted, or refused, or without an answer (nil: no family could be asked about). Told by the sync
     * of this process, before the family's folders are pulled.
     */
    func familyChecked(_ groupId: String?, accepted: Bool) {
        guard let groupId else { return familyChecks = [:] }
        familyCheckCount += 1
        familyChecks[groupId.lowercased()] = accepted ? familyCheckCount : nil
    }

    /* The number of the latest check of a folder's family, while that ended accepted. */
    private func acceptedCheck(of workspaceId: String) -> UInt64? { familyGroup(of: workspaceId).flatMap { familyChecks[$0.lowercased()] } }

    /*
     * Every live row the family folders' indexes hold: opened from the ledger, not trashed, and every
     * folder above it held and live up to the family folder's top. A row whose folder isn't held is
     * not answered (it can't be placed, or its folder was purged), nor is one the feed has a newer row
     * of that doesn't open here: what is held says where it was and what it was called before.
     */
    public func familyIndexed() -> [Opened] {
        var out: [Opened] = []
        for (workspaceId, index) in areaIndexes {
            var live: [String: Bool] = [:]
            func held(_ id: String) -> Opened? { trustedRow(NodeRef(workspaceId: workspaceId, nodeId: id)) }
            /* The newer row of it that came and didn't open here: where it is, and whether it's in the Trash, is that one's to say. */
            func newer(than row: NodeView) -> NodeView? { index.waiting[row.id.lowercased()].flatMap { row.isOlder(than: $0) ? $0 : nil } }
            func isLive(_ row: NodeView, depth: Int) -> Bool {
                let id = row.id.lowercased()
                if let known = live[id] { return known }
                let now = newer(than: row) ?? row
                var value = now.trashedAt == nil && depth < 256
                if value, let parent = now.parentId { value = held(parent).map { isLive($0.node, depth: depth + 1) } ?? false }
                live[id] = value
                return value
            }
            for id in index.ids { if let item = held(id), newer(than: item.node) == nil, isLive(item.node, depth: 0) { out.append(item) } }
        }
        return out
    }

    /* A family folder row's parent, by id alone, from the indexes: Recent's walk up through folders it holds. */
    func familyParent(of id: String) -> String? {
        for workspaceId in areaIndexes.keys {
            if let row = trustedRow(NodeRef(workspaceId: workspaceId, nodeId: id)) { return row.node.parentId }
        }
        return nil
    }

    /* What search looks through: the own catalogue and every family folder's index. */
    public func searchable() -> [Opened] { catalogueAll() + familyIndexed() }
}
