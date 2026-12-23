import Foundation

/*
 * Family folders in search and Recent, as the web's area catalogues have them: each family folder
 * whose keys opened after an accepted sync gets an index of its rows, pulled from its own change
 * feed and opened through the area ledger (never under a key from the personal path). It lives in
 * memory for the session: the mirror on disk holds one workspace per device (Vault+Catalogue), so
 * a launch pulls each family folder's feed from the start once, after the own catalogue is built,
 * and each sync after that pulls only what changed. A family let go of takes its index with it
 * (`forgetWorkspaces`), and so does a folder the caller no longer names.
 */
struct AreaIndex: Sendable {
    /* Replaced when the index is dropped: a pull that began before it files nothing after it. */
    let token = UUID()
    var cursor = 0
    /* Read to its head at least once: until then what it doesn't hold is no news. */
    var pulled = false
    /* The rows this index filed, lowercased: live or not, they are answered only while their row is held from the ledger. */
    var ids: Set<String> = []
    /* Rows that didn't open when they came (their folder not opened yet, a key the ledger holds back): tried again at each pull. */
    var waiting: [String: NodeView] = [:]
    /* What pulls changed and no `indexFamilyAreas` returned yet: a kept copy's look pulls this feed too. */
    var untold: Set<String> = []
    /* When the last `indexFamilyAreas` that read it to its head began asking: what the folder held before then is in here. */
    var asked: ContinuousClock.Instant?
    /* Read from its feed's beginning for a page that was missed (`missedPage`): once, for what is still missing then the server has that way. */
    var afresh = false
    /* Pulls filed so far: one that began before another was filed is out of date, and reads again from where that one left it. */
    var filed = 0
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
            let asked = ContinuousClock.now
            // One dropped meanwhile left an index that wasn't read, or none.
            if (try? await pullArea(workspaceId)) != nil, areaIndexes[workspaceId]?.pulled == true { areaIndexes[workspaceId]?.asked = asked }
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

    /* Whether a row of the folder waits for one its feed never named: a page this device missed, not what was inside a folder deleted for good. */
    private func missedPage(_ workspaceId: String) -> Bool {
        guard let index = areaIndexes[workspaceId] else { return false }
        return index.waiting.values.compactMap { $0.parentId?.lowercased() }.contains {
            !index.ids.contains($0) && index.waiting[$0] == nil && !removedRows.contains(NodeRef(workspaceId: workspaceId, nodeId: $0))
        }
    }

    /* The folder's feed from its beginning. What the index has is answered from meanwhile. */
    private func pullAreaAfresh(_ workspaceId: String) async throws {
        areaIndexes[workspaceId]?.cursor = 0
        _ = try await pullArea(workspaceId)
        areaIndexes[workspaceId]?.afresh = true
    }

    /* The folder's index at its feed's head, read afresh once where a page was missed; nil when it was let go of meanwhile. */
    func wholeArea(_ workspaceId: String) async throws -> AreaIndex? {
        _ = try await pullArea(workspaceId)
        if missedPage(workspaceId), areaIndexes[workspaceId]?.afresh == false { try await pullAreaAfresh(workspaceId) }
        guard isFamilyWorkspace(workspaceId), let index = areaIndexes[workspaceId], index.pulled else { return nil }
        return index
    }

    /* One family folder's feed from its cursor to the head, filed into its index. */
    func pullArea(_ workspaceId: String) async throws -> Set<String> {
        if areaIndexes[workspaceId] == nil { areaIndexes[workspaceId] = AreaIndex() }
        guard let start = areaIndexes[workspaceId] else { return [] }
        let token = start.token
        // The first read of the whole feed only: what a pull brings later is a few rows.
        let building = start.pulled ? nil : FamilyMarks.marks.beginInterval("Build family index", id: FamilyMarks.marks.makeSignpostID())
        var built = "failed"
        defer { if let building { FamilyMarks.marks.endInterval("Build family index", building, "\(built, privacy: .public)") } }
        var cursor = start.cursor
        var arrived: [NodeChange] = []
        // A cursor the server no longer remembers starts over from nothing, which names no deletion (the catalogue's rule).
        var refill = false
        var first = true
        while true {
            let page = try await api.changes(workspaceId: workspaceId, since: cursor, limit: feedPage)
            // Dropped meanwhile (its family let go of, the folder no longer named): nothing is filed after that.
            guard areaIndexes[workspaceId]?.token == token else { return [] }
            heard(kept: page.kept, replaced: page.replaced, head: page.head, of: workspaceId)
            if first && page.resync && cursor > 0 {
                first = false
                cursor = 0
                arrived = []
                refill = true
                continue
            }
            first = false
            arrived += page.changes
            cursor = page.nextCursor
            if !page.hasMore { break }
        }
        if building != nil { FamilyMarks.marks.emitEvent("Family feed read", "\(arrived.count) changes") }
        guard var index = areaIndexes[workspaceId], index.token == token, isFamilyWorkspace(workspaceId) else { return [] }
        if index.filed != start.filed { return try await pullArea(workspaceId) }
        var touched: Set<String> = []
        if refill {
            // What the refill doesn't name is gone, unless it changed after the refill ended (a write landing meanwhile): the next
            // pull brings that one (the catalogue's rule, `letGo`).
            let named = Set(arrived.compactMap { $0.node?.id.lowercased() })
            var later: Set<String> = []
            for id in index.ids where !named.contains(id) {
                let ref = NodeRef(workspaceId: workspaceId, nodeId: id)
                if let seq = opened[ref]?.node.changeSeq, seq > cursor {
                    later.insert(id)
                    continue
                }
                remove(ref)
                omittedRows.insert(ref)
                touched.insert(id)
            }
            index.ids = later
            index.waiting = [:]
        }
        var rows = index.waiting
        for change in arrived {
            switch change.kind {
            case "node":
                guard let node = change.node, node.workspaceId.lowercased() == workspaceId else { continue }
                rows[node.id.lowercased()] = node
            case "tombstone":
                guard let id = change.nodeId?.lowercased() else { continue }
                rows[id] = nil
                index.ids.remove(id)
                remove(NodeRef(workspaceId: workspaceId, nodeId: id))
                omittedRows.remove(NodeRef(workspaceId: workspaceId, nodeId: id))
                touched.insert(id)
            default: continue
            }
        }
        // Parents first: the ledger opens a row only under a folder it has opened. A parent filed before starts a chain.
        let (ordered, orphans) = parentsFirst(Array(rows.values)) { index.ids.contains($0.lowercased()) }
        let waited = index.waiting
        index.waiting = [:]
        for row in ordered {
            let id = row.id.lowercased()
            do {
                _ = try open(row)
                omittedRows.remove(row.ref)
                index.ids.insert(id)
                touched.insert(id)
            } catch {
                index.waiting[id] = row
            }
        }
        for row in orphans { index.waiting[row.id.lowercased()] = row }
        // One that came and didn't open is a change too: the row it replaces is no longer answered (`familyIndexed`).
        for (id, row) in index.waiting where waited[id] != row { touched.insert(id) }
        index.cursor = cursor
        index.pulled = true
        index.filed += 1
        index.untold.formUnion(touched)
        areaIndexes[workspaceId] = index
        built = "\(index.ids.count) rows, \(index.waiting.count) waiting"
        return touched
    }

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
