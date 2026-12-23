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
    /* How often the folder had been let go of when this index was made (`Mirror.letGoes`); nil when that couldn't be read. */
    let letGoes: Int?
    /* Read to its head at least once: until then what it doesn't hold is no news. */
    var pulled = false
    /* The rows this index filed, lowercased: live or not, they are answered only while their row is held from the ledger. */
    var ids: Set<String> = []
    /*
     * Rows the feed has as they are now and that isn't opened here, lowercased: it didn't open (yet), the copy no longer had
     * it, or its folder is gone or not here. What is held of one says how it was before, so it answers nothing; where it is
     * now is the feed's to say (`Feed.place`). Each is asked for again with every later pull.
     */
    var waiting: Set<String> = []
    /*
     * What changed, and what was said to be deleted, since the feed was last read to its end: judged once it is again. Halfway,
     * a folder may be gone and what was moved out of it still inside.
     */
    var heard: Set<String> = []
    var deleted: Set<String> = []
    /*
     * Rows a refill left out that changed after where the feed stood, so it said nothing of them yet: judged again at the end of
     * every pull, whether it names them or not, until the feed has come that far.
     */
    var ahead: Set<String> = []
    /* What pulls changed and no `indexFamilyAreas` returned yet: a kept copy's look pulls this feed too. */
    var untold: Set<String> = []
    /* When the last pull that read it to its head began asking: what the folder held before then is in here, opened or not. */
    var asked: ContinuousClock.Instant?
}

/*
 * A family's last check that ended accepted: its number, and how often each folder had been let go of as it began. A folder let
 * go of since was refused by another process (the Files extension), and only a later check accepted here opens it again: one
 * without an answer leaves this standing as it was. `latest`: no check of the family ended otherwise since.
 */
struct AcceptedCheck: Sendable {
    let number: UInt64
    var letGoes: [String: Int]
    var latest = true
}

/* What a session of a family folder's feed came to: its report, the rows it handed to open in order, and where the copy stands. */
private struct AreaReading {
    var report: SyncReport
    var handed: [OpenRow]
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
     * Whether each of these family folders was read to its feed's head by a pass that asked after `since`, and none of them has
     * `id`: not as a row that didn't open, nor as one whose folder isn't here.
     */
    public func areasRead(_ workspaceIds: [String], since: ContinuousClock.Instant, for id: String) -> Bool {
        workspaceIds.map { $0.lowercased() }.allSatisfy { workspaceId in
            guard isFamilyWorkspace(workspaceId), let index = areaIndexes[workspaceId], let asked = index.asked else { return false }
            return asked >= since && index.feed.place(id: id.lowercased()) == nil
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
        // A refusal of ours the mirror doesn't know yet comes first: nothing asked for before it is kept, by any process.
        guard let mirror = areaMirror(), refusalsKept([workspaceId]), let letGoes = mirror.letGoes(of: workspaceId) else {
            throw DriveAPIError.transport("HushOS couldn't read this phone's copy of your drive. Try again.")
        }
        guard isFamilyWorkspace(workspaceId) else { return [] }
        if areaIndexes[workspaceId] == nil { areaIndexes[workspaceId] = AreaIndex(feed: HushOSClient.Feed(workspaceId: workspaceId), letGoes: letGoes) }
        guard let start = areaIndexes[workspaceId] else { return [] }
        // Before anything is asked: the rows are marked for the next launch only under the very check they were read after.
        let check = acceptedCheck(of: workspaceId)
        guard start.letGoes == letGoes, let check, check.letGoes[workspaceId, default: 0] == letGoes else {
            areaLetGo(workspaceId)
            return []
        }
        let asked = ContinuousClock.now
        let (token, feed) = (start.token, start.feed)
        // The first read of the whole feed only: what a pull brings later is a few rows.
        let building = start.pulled ? nil : FamilyMarks.marks.beginInterval("Build family index", id: FamilyMarks.marks.makeSignpostID())
        var built = "failed"
        defer { if let building { FamilyMarks.marks.endInterval("Build family index", building, "\(built, privacy: .public)") } }
        // And what a key change made here dropped, to be read again under the folder's new key: the feed may never name those rows again.
        let dropped = start.ids.filter { id in
            let ref = NodeRef(workspaceId: workspaceId, nodeId: id)
            return trustedRow(ref) == nil && !removedRows.contains(ref)
        }
        areaIndexes[workspaceId]?.waiting.formUnion(dropped)
        feed.reopen(ids: Array(start.waiting.union(dropped)))
        while true {
            guard let read = try await readArea(workspaceId, token, from: feed, mirror, letGoes) else { return [] }
            guard read.report.reachedHead else {
                feed.reopen(ids: read.handed.map(\.id))
                if let failure = read.report.failure { throw Self.error(of: failure, thrown: nil) }
                continue
            }
            // A pull that brought nothing wrote nothing either, which would have said so: let go of meanwhile, no row of it opens.
            guard let now = mirror.letGoes(of: workspaceId) else {
                feed.reopen(ids: read.handed.map(\.id))
                throw DriveAPIError.transport("HushOS couldn't read this phone's copy of your drive. Try again.")
            }
            guard now == letGoes else {
                areaLetGo(workspaceId)
                return []
            }
            if building != nil { FamilyMarks.marks.emitEvent("Family feed read", "\(read.handed.count) rows to open") }
            var touched = settle(read, of: workspaceId)
            touched.formUnion(try openArea(read.handed, of: workspaceId, from: feed, mirror))
            guard let index = areaIndexes[workspaceId] else { return [] }
            areaIndexes[workspaceId]?.pulled = true
            areaIndexes[workspaceId]?.asked = asked
            built = "\(index.ids.count) rows, \(index.waiting.count) waiting"
            // What the next launch may draw from this copy before it asks: only under a top folder that opened.
            if let now = acceptedCheck(of: workspaceId), now.latest, now.number == check.number, index.ids.contains(where: { id in
                !waits(index, workspaceId, id) && trustedRow(NodeRef(workspaceId: workspaceId, nodeId: id)).map { $0.node.parentId == nil } == true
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
        // The deletions the page just handed over names. They count once the feed went on from it: a page it refused says nothing.
        var named: Set<String> = []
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
            case .commit, .ask: heardDeleted(&named, of: workspaceId)
            case .finished(let report) where report.reachedHead: heardDeleted(&named, of: workspaceId)
            default: break
            }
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
                named = Set(page.changes.lazy.filter { $0.kind == "tombstone" }.compactMap { $0.nodeId?.lowercased() })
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
                case .letGo:
                    areaLetGo(workspaceId)
                    return nil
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
                areaIndexes[workspaceId]?.heard.formUnion(report.changes.lazy.map { $0.id.lowercased() })
                return AreaReading(report: report, handed: handed, at: at)
            }
        }
    }

    /*
     * Another process let go of the folder (the Files extension heard the family refused): what the index answered goes, told as
     * changed, and a new one starts from nothing.
     */
    private func areaLetGo(_ workspaceId: String) {
        guard let index = areaIndexes[workspaceId] else { return }
        var next = AreaIndex(feed: HushOSClient.Feed(workspaceId: workspaceId), letGoes: areaMirror()?.letGoes(of: workspaceId))
        next.untold = index.untold.union(index.ids)
        areaIndexes[workspaceId] = next
    }

    private func heardDeleted(_ named: inout Set<String>, of workspaceId: String) {
        areaIndexes[workspaceId]?.deleted.formUnion(named)
        named = []
    }

    /*
     * The feed read to its end: what changed since it last was, judged as it is now; every id that changed. What is deleted
     * goes; every row newer than the one held here answers nothing until it is opened. A first reading names no change, and
     * hands out no row whose folder is missing or gone: every row held already, from a listing, is judged by it then.
     */
    private func settle(_ read: AreaReading, of workspaceId: String) -> Set<String> {
        guard var index = areaIndexes[workspaceId] else { return [] }
        var touched: Set<String> = []
        func behind(_ id: String, _ change: UInt64) {
            guard heldChange(workspaceId, id) < change else { return }
            if index.waiting.insert(id).inserted { touched.insert(id) }
        }
        var judged = index.heard.union(index.deleted).union(index.ahead)
        if read.report.built { judged.formUnion(opened.values(in: workspaceId).keys.filter { heldChange(workspaceId, $0) > 0 }) }
        index.ahead = []
        for id in judged {
            if let now = index.feed.place(id: id) {
                touched.insert(id)
                behind(id, now.changeSeq)
                continue
            }
            let ref = NodeRef(workspaceId: workspaceId, nodeId: id)
            if index.deleted.contains(id) {
                remove(ref)
                omittedRows.remove(ref)
            } else {
                // Left out by a refill, which names no deletion: one changed after where the feed stands (a write landing
                // meanwhile) can't be judged by that yet, and the next pull brings it.
                if let held = opened[ref]?.node.changeSeq, UInt64(clamping: held) > read.at.cursor {
                    index.ahead.insert(id)
                    continue
                }
                remove(ref)
                omittedRows.insert(ref)
            }
            index.ids.remove(id)
            index.waiting.remove(id)
            touched.insert(id)
        }
        index.heard = []
        index.deleted = []
        for row in read.handed { behind(row.id.lowercased(), row.changeSeq) }
        index.untold.formUnion(touched)
        areaIndexes[workspaceId] = index
        return touched
    }

    /* The change of the row the ledger opened here; 0 with none. */
    private func heldChange(_ workspaceId: String, _ id: String) -> UInt64 {
        UInt64(clamping: trustedRow(NodeRef(workspaceId: workspaceId, nodeId: id))?.node.changeSeq ?? 0)
    }

    /*
     * Whether what is held of a row says how it was before: the feed has it newer, not opened here. A write from here may have
     * moved it on since. One this index didn't open (a listing did, and its folder is missing or gone in the feed) is compared
     * with the feed each time.
     */
    func waits(_ index: AreaIndex, _ workspaceId: String, _ id: String) -> Bool {
        let waiting = index.waiting.contains(id), held = heldChange(workspaceId, id)
        guard waiting || (held > 0 && !index.ids.contains(id)) else { return false }
        return index.feed.place(id: id).map { held < $0.changeSeq } ?? waiting
    }

    /* Whether where a family folder's row is can't be told from what is held: it, or a folder above it, is newer in the feed. */
    public func unplaced(_ ref: NodeRef) -> Bool {
        guard isFamilyWorkspace(ref.workspaceId), let index = areaIndexes[ref.workspaceId] else { return false }
        var at: String? = ref.nodeId
        for _ in 0 ..< 256 {
            guard let id = at else { return false }
            if waits(index, ref.workspaceId, id) { return true }
            at = trustedRow(NodeRef(workspaceId: ref.workspaceId, nodeId: id))?.node.parentId?.lowercased()
        }
        return false
    }

    /*
     * The rows a session handed, each after its folder, opened through the ledger from this phone's copy; every id that
     * changed by it. One that won't open (no key for its folder yet), or that another process has moved on, waits. Ended
     * before the last one, all of them are handed again.
     */
    private func openArea(_ rows: [OpenRow], of workspaceId: String, from feed: HushOSClient.Feed, _ mirror: Mirror) throws -> Set<String> {
        guard var index = areaIndexes[workspaceId] else { return [] }
        let decoder = JSONDecoder()
        var touched: Set<String> = []
        defer {
            index.untold.formUnion(touched)
            areaIndexes[workspaceId] = index
        }
        for start in stride(from: 0, to: rows.count, by: Self.bodiesAtOnce) {
            let part = rows[start ..< min(start + Self.bodiesAtOnce, rows.count)]
            guard let bodies = mirror.bodies(workspaceId, part.map(\.id)) else {
                feed.reopen(ids: rows.map(\.id))
                throw DriveAPIError.transport("HushOS couldn't read this phone's copy of your drive. Try again.")
            }
            for row in part {
                let id = row.id.lowercased()
                guard let kept = bodies[row.id], kept.changeSeq == row.changeSeq, let body = kept.body,
                      let node = try? decoder.decode(NodeView.self, from: body), (try? open(node)) != nil else {
                    index.waiting.insert(id)
                    continue
                }
                omittedRows.remove(node.ref)
                let added = index.ids.insert(id).inserted
                if index.waiting.remove(id) != nil || added { touched.insert(id) }
            }
        }
        return touched
    }

    /* Rows whose sealed bodies are read together: more, and the mirror reads through every row it has of any folder (`Mirror.bodies`). */
    private static let bodiesAtOnce = 500

    /*
     * What a family folder holds as the server has it, in the Trash and inside it too: the rows open here, and those that
     * aren't, nil for one this app can't read. Its feed is read to the end now, under a check this process saw accepted; never
     * what was only kept. Nil when it can't be said, a row that is on its way among it.
     */
    func areaHeld(_ workspaceId: String) async throws -> (open: [Opened], shut: [NodeView?])? {
        _ = try await pullArea(workspaceId)
        guard isFamilyWorkspace(workspaceId), let index = areaIndexes[workspaceId], index.pulled else { return nil }
        let ids = [HushOSClient.Standing.live, .trashed, .inTrash, .waiting].flatMap { index.feed.all(standing: $0) }
        var open: [Opened] = [], shut: [String] = []
        for id in ids where !removedRows.contains(NodeRef(workspaceId: workspaceId, nodeId: id)) {
            if !waits(index, workspaceId, id), let row = trustedRow(NodeRef(workspaceId: workspaceId, nodeId: id)) { open.append(row) } else { shut.append(id) }
        }
        let decoder = JSONDecoder()
        var rows: [NodeView?] = []
        for start in stride(from: 0, to: shut.count, by: Self.bodiesAtOnce) {
            let part = Array(shut[start ..< min(start + Self.bodiesAtOnce, shut.count)])
            guard let kept = areaMirror()?.bodies(workspaceId, part) else { return nil }
            for id in part {
                guard let row = kept[id], row.changeSeq == index.feed.place(id: id)?.changeSeq else { return nil }
                rows.append(row.body.flatMap { try? decoder.decode(NodeView.self, from: $0) })
            }
        }
        return (open, rows)
    }

    /* The live rows of a family folder that came and don't open here. One another process has moved on is only on its way. */
    func unopened(_ workspaceId: String) -> [NodeView] {
        guard let index = areaIndexes[workspaceId], !index.waiting.isEmpty else { return [] }
        let live = index.waiting.compactMap { id in index.feed.place(id: id).flatMap { $0.standing == .live ? (id, $0.changeSeq) : nil } }
        let decoder = JSONDecoder()
        return stride(from: 0, to: live.count, by: Self.bodiesAtOnce).flatMap { start in
            let part = live[start ..< min(start + Self.bodiesAtOnce, live.count)]
            let bodies = areaMirror()?.bodies(workspaceId, part.map(\.0)) ?? [:]
            return part.compactMap { id, change in
                bodies[id].flatMap { $0.changeSeq == change ? $0.body : nil }.flatMap { try? decoder.decode(NodeView.self, from: $0) }
            }
        }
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

    /* A family's check begins: how often its folders were let go of so far. One let go of by another process from here on isn't accepted by it. */
    func familyChecking(_ groupId: String) {
        _ = refusalsKept(refusalsOwed)
        checksBegun[groupId.lowercased()] = areaMirror()?.letGoes()
    }

    /*
     * A family's check ended: accepted, or refused, or without an answer (nil: no family could be asked about). Told by the sync
     * of this process, before the family's folders are pulled.
     */
    func familyChecked(_ groupId: String?, accepted: Bool) {
        guard let key = groupId?.lowercased() else {
            for key in familyChecks.keys { familyChecks[key]?.latest = false }
            return
        }
        // A join's own check says no beginning: the folders are new to this phone then.
        let begun = checksBegun.removeValue(forKey: key) ?? (accepted ? areaMirror()?.letGoes() : nil)
        familyCheckCount += 1
        if accepted { familyChecks[key] = begun.map { AcceptedCheck(number: familyCheckCount, letGoes: $0) } } else { familyChecks[key]?.latest = false }
    }

    /* The last check of a folder's family that ended accepted. */
    private func acceptedCheck(of workspaceId: String) -> AcceptedCheck? { familyGroup(of: workspaceId).flatMap { familyChecks[$0.lowercased()] } }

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
            /* Where it is, and whether it's in the Trash, is the newer row's to say where one came and didn't open here. */
            func isLive(_ id: String, depth: Int) -> Bool {
                if let known = live[id] { return known }
                let now = waits(index, workspaceId, id) ? index.feed.place(id: id) : nil
                let row = held(id)?.node
                var value = depth < 256
                    && (waits(index, workspaceId, id) ? now?.standing == .live || now?.standing == .inTrash : row.map { $0.trashedAt == nil } ?? false)
                if value, let parent = now.map(\.parent) ?? row?.parentId { value = isLive(parent.lowercased(), depth: depth + 1) }
                live[id] = value
                return value
            }
            for id in index.ids { if let item = held(id), isLive(id, depth: 0), !waits(index, workspaceId, id) { out.append(item) } }
        }
        return out
    }

    /* A family folder row's parent, by id alone, from the indexes: Recent's walk up through folders it holds. */
    func familyParent(of id: String) -> String? {
        for (workspaceId, index) in areaIndexes {
            guard let row = trustedRow(NodeRef(workspaceId: workspaceId, nodeId: id)) else { continue }
            return waits(index, workspaceId, id.lowercased()) ? index.feed.place(id: id.lowercased())?.parent : row.node.parentId
        }
        return nil
    }

    /* What search looks through: the own catalogue and every family folder's index. */
    public func searchable() -> [Opened] { catalogueAll() + familyIndexed() }
}
