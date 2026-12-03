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
}

extension Vault {
    /*
     * Indexes these family folders (route 25's workspaces of the accepted families), pulling each one's
     * feed from where its index stands; folders not named any more are dropped. Returns the ids that
     * came, changed or went. A folder whose pull fails keeps what it had and is asked again next time.
     */
    @discardableResult
    public func indexFamilyAreas(_ workspaceIds: [String]) async -> Set<String> {
        let wanted = Set(workspaceIds.map { $0.lowercased() }.filter { isFamilyWorkspace($0) })
        for gone in areaIndexes.keys where !wanted.contains(gone) { areaIndexes[gone] = nil }
        var touched: Set<String> = []
        for workspaceId in wanted.sorted() {
            if let pulled = try? await pullArea(workspaceId) { touched.formUnion(pulled) }
        }
        return touched
    }

    /* One family folder's feed from its cursor to the head, filed into its index. */
    func pullArea(_ workspaceId: String) async throws -> Set<String> {
        if areaIndexes[workspaceId] == nil { areaIndexes[workspaceId] = AreaIndex() }
        guard let start = areaIndexes[workspaceId] else { return [] }
        let token = start.token
        var cursor = start.cursor
        var arrived: [NodeChange] = []
        // A cursor the server no longer remembers starts over from nothing, which names no deletion (the catalogue's rule).
        var refill = false
        var first = true
        while true {
            let page = try await api.changes(workspaceId: workspaceId, since: cursor, limit: feedPage)
            // Dropped meanwhile (its family let go of, the folder no longer named): nothing is filed after that.
            guard areaIndexes[workspaceId]?.token == token else { return [] }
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
        guard var index = areaIndexes[workspaceId], index.token == token, isFamilyWorkspace(workspaceId) else { return [] }
        var touched: Set<String> = []
        if refill {
            // What the refill doesn't name is gone.
            let named = Set(arrived.compactMap { $0.node?.id.lowercased() })
            for id in index.ids where !named.contains(id) {
                remove(NodeRef(workspaceId: workspaceId, nodeId: id))
                omittedRows.insert(NodeRef(workspaceId: workspaceId, nodeId: id))
                touched.insert(id)
            }
            index.ids = []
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
        index.cursor = cursor
        index.pulled = true
        areaIndexes[workspaceId] = index
        return touched
    }

    /*
     * Every live row the family folders' indexes hold: opened from the ledger, not trashed, and every
     * folder above it held and live up to the family folder's top. A row whose folder isn't held is
     * not answered (it can't be placed, or its folder was purged).
     */
    public func familyIndexed() -> [Opened] {
        var out: [Opened] = []
        for (workspaceId, index) in areaIndexes {
            var live: [String: Bool] = [:]
            func row(_ id: String) -> Opened? { trustedRow(NodeRef(workspaceId: workspaceId, nodeId: id)) }
            func isLive(_ item: Opened, depth: Int) -> Bool {
                let id = item.id.lowercased()
                if let known = live[id] { return known }
                var value = item.node.trashedAt == nil && depth < 256
                if value, let parent = item.node.parentId { value = row(parent).map { isLive($0, depth: depth + 1) } ?? false }
                live[id] = value
                return value
            }
            for id in index.ids { if let item = row(id), isLive(item, depth: 0) { out.append(item) } }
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
