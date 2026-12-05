import Foundation
import HushOSCore
import os

/*
 * Marks for Instruments' Points of Interest: building the catalogue, and within it the pulls, reading the mirror and
 * filing the rows, each build under its own id. The app marks the whole of opening the drive (DriveStore.loadRoot). The
 * same marks stay when the catalogue moves to the shared crate, so the two can be timed alike (docs/client-design.md,
 * section 8, "When to stop").
 */
let catalogueMarks = OSSignposter(subsystem: "com.hushos.app", category: .pointsOfInterest)

/*
 * The catalogue, as the web builds one from its mirror: the whole workspace
 * opened in memory, parents first, so folders, recents, trash and search
 * answer without a request. The first build pulls the entire change feed
 * (a feed is state, not a log: every node appears once, as it is now); after
 * that a sync pulls only what changed since the cursor. Shared folders live in
 * other workspaces and keep going to the network.
 */
public enum CatalogueState: Equatable, Sendable {
    case idle, building, ready
    case failed(String)
}

/* What a pull brought, and whether the catalogue is filed again from the mirror: the pull started from nothing, or cleared it (`resync`). */
struct PulledFeed: Sendable {
    var changes: [NodeChange]
    var reset: Bool
}

struct FiledRow: Equatable, Sendable {
    var parent: String?
    var seq: Int?
    var trashed: String?
    /* Held only as a row that doesn't open here. */
    var closed = false
}

extension Vault {
    /*
     * The mirror one pull (or read of it) at a time in this process. Pulls run on one actor but
     * interleave at every request: a page another pull applied after a `resync` cleared the mirror
     * would move its cursor past rows the refill had not brought back, and no later pull or build
     * would ever bring them.
     */
    func withFeedTurn<T>(_ body: () async throws -> T) async throws -> T {
        if feedBusy { await withCheckedContinuation { feedWaiting.append($0) } } else { feedBusy = true }
        defer { if feedWaiting.isEmpty { feedBusy = false } else { feedWaiting.removeFirst().resume() } }
        return try await body()
    }

    /*
     * Pulls the feed from the mirror's cursor (or from nothing) to the head, committing each page;
     * returns what arrived. `resync` speaks of the cursor a pull starts from (the web client's
     * rule): the later pages of a refill sit below the server's dropped tombstones by nature, and
     * heeding it there would start the refill over for ever.
     */
    private func pullFeed(_ workspaceId: String, fromNothing: Bool = false) async throws -> PulledFeed {
        guard let mirror else { return PulledFeed(changes: [], reset: false) }
        return try await withFeedTurn {
            if fromNothing { mirror.clear(workspaceId) }
            var arrived: [NodeChange] = []
            var cursor = mirror.cursor(workspaceId)
            // From nothing, a pull names no deletion: what a catalogue held is filed again from the rows.
            var reset = cursor == 0
            var first = true
            while true {
                let page = try await api.changes(workspaceId: workspaceId, since: cursor, limit: feedPage)
                if first && page.resync && cursor > 0 {
                    // The cursor predates what the server still remembers: start over from nothing.
                    mirror.clear(workspaceId)
                    arrived = []
                    cursor = 0
                    reset = true
                    continue
                }
                first = false
                guard mirror.apply(workspaceId, changes: page.changes, nextCursor: page.nextCursor) else {
                    throw DriveAPIError.transport("HushOS is catching up with a change. Try again.")
                }
                arrived += page.changes
                cursor = page.nextCursor
                if !page.hasMore { break }
            }
            return PulledFeed(changes: arrived, reset: reset)
        }
    }

    /* Rows in an order every parent precedes its children; rows whose parent is missing come back separately. */
    func parentsFirst(_ rows: [NodeView], known: (String) -> Bool = { _ in false }) -> (ordered: [NodeView], orphans: [NodeView]) {
        let byId = Dictionary(rows.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        var children: [String: [NodeView]] = [:]
        var roots: [NodeView] = []
        var orphans: [NodeView] = []
        for row in rows {
            if let parent = row.parentId {
                if byId[parent] != nil { children[parent, default: []].append(row) }
                // A parent already open (a sync's batch sits under the catalogue) starts a chain like a root.
                else if known(parent) { roots.append(row) }
                else { orphans.append(row) }
            } else {
                roots.append(row)
            }
        }
        var ordered: [NodeView] = []
        ordered = roots
        var next = 0
        while next < ordered.count {
            ordered += children[ordered[next].id] ?? []
            next += 1
        }
        return (ordered, orphans)
    }

    /* An item of this account's own workspace by id: the catalogue is that workspace and nothing else. */
    func own(_ id: String) -> Opened? {
        guard let ws = workspace?.workspaceId else { return nil }
        return opened[NodeRef(workspaceId: ws, nodeId: id)]
    }

    /*
     * Opens rows into the catalogue (parents first) and files them under their parents; a row of another workspace is not
     * the feed's. One that doesn't open is kept as that (`catalogueClosed`): its folder shows it, and what is kept of it stays.
     */
    private func file(_ rows: [NodeView]) {
        guard let ws = workspace?.workspaceId.lowercased() else { return }
        for row in rows where row.workspaceId.lowercased() == ws {
            opened[row.ref] = nil
            catalogueParents[row.id] = row.parentId
            do { _ = try open(row) } catch {
                if error is IdCollision { continue }
                catalogueClosed[row.ref] = row
                // The feed has it: trashed or not is its row's to say now, never an earlier trash made here.
                removedRows.remove(row.ref)
                continue
            }
            if let parent = row.parentId {
                rememberParent(row.id, parent: parent)
                catalogueChildren[parent, default: []].insert(row.id)
            }
        }
    }

    /* The rows that didn't open and may now, their folders held here or come with `arrived`: each may have waited for its folder's row. */
    private func closedRows(besides arrived: [NodeView]) -> [NodeView] {
        let here = Set(arrived.map(\.ref))
        func placed(_ row: NodeView) -> Bool {
            var cursor = row
            for _ in 0 ..< 256 {
                guard let parent = cursor.parentId else { return true }
                let ref = NodeRef(workspaceId: row.workspaceId, nodeId: parent)
                if here.contains(ref) || opened[ref] != nil { return true }
                guard let above = catalogueClosed[ref] else { return false }
                cursor = above
            }
            return false
        }
        return catalogueClosed.values.filter { !here.contains($0.ref) && placed($0) }
    }

    /*
     * Builds the catalogue for this account's workspace; a second call while
     * ready is free. Returns whether the feed was pulled: false when the tree
     * opened from the phone alone, or nothing was built.
     */
    @discardableResult
    public func buildCatalogue() async -> Bool {
        if catalogueState == .ready { return false }
        if let running = catalogueBuilding {
            // Someone else started it: wait until it is done, so callers can rely on the state after this returns.
            _ = await running.value
            return false
        }
        let build = Task { await self.performBuild() }
        catalogueBuilding = build
        let pulled = await build.value
        catalogueBuilding = nil
        return pulled
    }

    /*
     * `pulled`: the caller's pull just reached the head, so the build files from the mirror as it
     * stands rather than asking again (a second request failing would leave the catalogue on what
     * the refill dropped).
     */
    private func performBuild(pulled already: Bool = false) async -> Bool {
        guard let mirror else { return false }
        let mark = catalogueMarks.makeSignpostID()
        let building = catalogueMarks.beginInterval("Build catalogue", id: mark, "\(already ? "after a sync's pull" : "with its own pull")")
        defer { catalogueMarks.endInterval("Build catalogue", building) }
        catalogueState = .building
        let workspaceId: String
        do { workspaceId = try await loadWorkspace().workspaceId } catch {
            catalogueState = .failed(ErrorWords.say(error) ?? ErrorWords.generic)
            return false
        }
        do {
            // One workspace per device: another account's tree is not kept beside this one.
            for other in mirror.workspaces() where other != workspaceId { mirror.clear(other) }
            var pulled = true
            if !already {
                let pulling = catalogueMarks.beginInterval("Pull feed", id: mark, "from the cursor")
                defer { catalogueMarks.endInterval("Pull feed", pulling) }
                do { _ = try await pullFeed(workspaceId) } catch DriveAPIError.transport(let message) {
                    // No network: the tree already on this phone opens as it was; the next sync catches up.
                    if mirror.cursor(workspaceId) == 0 { throw DriveAPIError.transport(message) }
                    pulled = false
                }
            }
            // The rows with the cursor they stand at, read in the mirror's turn so no refill is halfway through them.
            let reached = pulled
            func read() async throws -> (rows: [NodeView], cursor: Int) {
                try await withFeedTurn {
                    // Once the turn is had: a pull holding it is not the mirror's reading.
                    let reading = catalogueMarks.beginInterval("Read mirror", id: mark)
                    defer { catalogueMarks.endInterval("Read mirror", reading) }
                    let rows = mirror.rows(workspaceId)
                    cataloguePurged.formUnion(mirror.purged(workspaceId))
                    if reached { mirror.prunePurged(workspaceId, rows: rows) }
                    return (rows, mirror.cursor(workspaceId))
                }
            }
            var (rows, cursor) = try await read()
            if missedPage(parentsFirst(rows).orphans) && pulled {
                // A row without its parent is a page this device missed: start over once.
                let refilling = catalogueMarks.beginInterval("Pull feed", id: mark, "from nothing, a page was missed")
                do { _ = try await pullFeed(workspaceId, fromNothing: true) } catch {
                    catalogueMarks.endInterval("Pull feed", refilling)
                    throw error
                }
                catalogueMarks.endInterval("Pull feed", refilling)
                (rows, cursor) = try await read()
            }
            // Over a catalogue already filed, what differs is owed to the next sync (`takeOwed`): its cursor is at the head by then.
            let filing = catalogueMarks.beginInterval("File catalogue", id: mark, "\(rows.count) rows")
            let before = catalogueFiled ? filedRows() : nil
            letGo(of: rows, at: cursor, in: workspaceId)
            catalogueChildren = [:]
            catalogueClosed = [:]
            let ordered = parentsFirst(rows).ordered
            file(ordered)
            catalogueHeldBack = []
            holdBack(rows, except: ordered, atHead: pulled, in: workspaceId)
            if let before { catalogueOwed.formUnion(differing(before, filedRows())) }
            catalogueMarks.endInterval("File catalogue", filing)
            catalogueState = .ready
            catalogueFiled = true
            catalogueBehind = false
            return pulled
        } catch {
            catalogueState = .failed(ErrorWords.say(error) ?? ErrorWords.generic)
            return false
        }
    }

    /*
     * Pulls what changed since the cursor and files it; returns the ids that
     * changed, or nil when the server was not asked because the catalogue was
     * still being built or had to open from the phone alone.
     */
    @discardableResult
    public func sync() async throws -> Set<String>? {
        guard catalogueState == .ready, let mirror else {
            // Built again over one already filed (rows under a folder never seen, keys rotated, a build that failed):
            // what differs is told, or it would stay unsaid, the cursor being at the head by then.
            if catalogueFiled { return await rebuildCatalogue() }
            return await buildCatalogue() ? [] : nil
        }
        let workspaceId = try await loadWorkspace().workspaceId
        let from = mirror.cursor(workspaceId)
        let pulled: PulledFeed
        do { pulled = try await pullFeed(workspaceId) } catch {
            // The next pull starts past the pages that landed, and would never bring them again.
            if mirror.cursor(workspaceId) != from { catalogueBehind = true }
            throw error
        }
        // A refill names no deletion: the catalogue is filed again from the mirror, and what left it is told.
        if pulled.reset || catalogueBehind { return await rebuildCatalogue(pulled: true) }
        let changes = pulled.changes
        // What a build over the filed catalogue found and no sync returned yet goes with this one.
        var touched = takeOwed()
        if changes.isEmpty { return touched }
        var rows: [NodeView] = []
        for change in changes {
            switch change.kind {
            case "node":
                guard let node = change.node, node.workspaceId.lowercased() == workspaceId.lowercased() else { continue }
                if let old = recordedParent(node.id), old != node.parentId {
                    catalogueChildren[old]?.remove(node.id)
                    touched.insert(old)
                }
                rows.append(node)
                touched.insert(node.id)
                if let parent = node.parentId { touched.insert(parent) }
            case "tombstone":
                guard let id = change.nodeId else { continue }
                if let parent = recordedParent(id) ?? parents[id] { catalogueChildren[parent]?.remove(id); touched.insert(parent) }
                remove(id, in: workspaceId)
                cataloguePurged.insert(id)
                touched.insert(id)
            default: continue
            }
        }
        let waiting = closedRows(besides: rows)
        rows += waiting
        // Changed rows may include a folder whose key rotated: its children are re-opened after it.
        let batchRows = rows + descendants(of: rows.map(\.id), except: Set(rows.map(\.id)))
        let batch = Set(batchRows.map(\.id))
        let (ordered, orphans) = parentsFirst(batchRows) { id in !batch.contains(id) && own(id) != nil }
        file(ordered)
        for row in waiting where own(row.id) != nil {
            touched.insert(row.id)
            if let parent = row.parentId { touched.insert(parent) }
        }
        // A folder that rows held back are or wait for (moved out of one deleted for good, or on a later page than what is
        // inside it): those didn't change and come with no pull, so the catalogue is filed again from the mirror.
        if ordered.contains(where: { $0.isFolder && catalogueHeldBack.contains($0.id) }) {
            catalogueOwed.formUnion(touched)
            return await rebuildCatalogue(pulled: true)
        }
        let missed = missedPage(orphans)
        holdBack(batchRows, except: ordered, atHead: true, in: workspaceId)
        // A row under a folder this device never saw: the next build fills the gap.
        if missed || !mirror.hasRows(workspaceId) { catalogueState = .idle }
        return touched
    }

    /*
     * The catalogue built again inside a sync, over the one filed: from the mirror as the sync's
     * pull left it (`pulled`), or with a pull of its own. Returns what differs (`catalogueOwed`),
     * or nil when the build did not reach the server; what it owes then waits for the next sync.
     */
    private func rebuildCatalogue(pulled already: Bool = false) async -> Set<String>? {
        catalogueState = .idle
        let pulled: Bool
        if already {
            // A build already running didn't see this refill: it finishes first, then the refill is filed.
            if let running = catalogueBuilding { _ = await running.value }
            let build = Task { await self.performBuild(pulled: true) }
            catalogueBuilding = build
            pulled = await build.value
            catalogueBuilding = nil
        } else {
            pulled = await buildCatalogue()
        }
        guard catalogueState == .ready, pulled else { return nil }
        return takeOwed()
    }

    /* What builds over a filed catalogue found different and no sync has returned yet; returned once. */
    private func takeOwed() -> Set<String> {
        defer { catalogueOwed = [] }
        return catalogueOwed
    }

    /* Each own row's place and sequence, as the catalogue holds them: what a build over it compares. */
    private func filedRows() -> [String: FiledRow] {
        guard let ws = workspace?.workspaceId else { return [:] }
        func filed(_ node: NodeView, closed: Bool) -> FiledRow { FiledRow(parent: node.parentId, seq: node.changeSeq, trashed: node.trashedAt, closed: closed) }
        var rows = opened.values(in: ws).mapValues { filed($0.node, closed: false) }
        for (ref, node) in catalogueClosed where rows[ref.nodeId] == nil { rows[ref.nodeId] = filed(node, closed: true) }
        return rows
    }

    /* The ids whose row came, went, moved or changed between two filings, with the folders they left and entered. */
    private func differing(_ before: [String: FiledRow], _ after: [String: FiledRow]) -> Set<String> {
        var touched: Set<String> = []
        for id in Set(before.keys).union(after.keys) where before[id] != after[id] {
            touched.insert(id)
            if let parent = before[id]?.parent { touched.insert(parent) }
            if let parent = after[id]?.parent { touched.insert(parent) }
        }
        return touched
    }

    /*
     * Rows of this workspace the mirror no longer holds, though the feed has passed where they last
     * changed, are gone: a refill names no deletion, so they leave as a tombstone would take them
     * (`remove`). A row changed after the cursor (a write landing meanwhile), or without a
     * sequence, stays. The mirror holds every live row up to its cursor: pages commit with it.
     */
    private func letGo(of rows: [NodeView], at cursor: Int, in workspaceId: String) {
        let held = Set(rows.map { $0.id.lowercased() })
        for (id, item) in opened.values(in: workspaceId) where !held.contains(id) {
            guard let seq = item.node.changeSeq, seq <= cursor else { continue }
            remove(id, in: workspaceId)
        }
    }

    /*
     * Rows the mirror keeps and the catalogue can't place: an older row of one, opened where it was
     * before, is not answered either. One in a folder deleted for good, with the feed read to its head
     * (`atHead`), is marked as its tombstone will (Info closes); filed again, the mark goes.
     */
    private func holdBack(_ rows: [NodeView], except ordered: [NodeView], atHead: Bool, in workspaceId: String) {
        let placed = Set(ordered.map(\.id))
        let left = Dictionary(rows.filter { !placed.contains($0.id) }.map { ($0.id, $0) }, uniquingKeysWith: { _, latest in latest })
        for row in left.values {
            catalogueHeldBack.insert(row.id)
            if let parent = row.parentId { catalogueHeldBack.insert(parent) }
            var missing = row.parentId
            for _ in 0 ..< 256 { if let id = missing, let above = left[id] { missing = above.parentId } else { break } }
            let gone = atHead && missing.map(cataloguePurged.contains) == true
            if gone { remove(row.id, in: workspaceId) } else { opened[NodeRef(workspaceId: workspaceId, nodeId: row.id)] = nil }
        }
    }

    /* Whether any of these rows without a parent here is a page this device missed, not what was inside a folder deleted for good. */
    private func missedPage(_ orphans: [NodeView]) -> Bool {
        orphans.contains { row in row.parentId.map { !cataloguePurged.contains($0) } ?? false }
    }

    /* Where an own row was filed, whether it opens here or not. */
    private func recordedParent(_ id: String) -> String? {
        guard let ws = workspace?.workspaceId else { return nil }
        return own(id)?.node.parentId ?? catalogueClosed[NodeRef(workspaceId: ws, nodeId: id)]?.parentId
    }

    /* Each id once, whatever the folders say of each other: a place a folder was last seen in may be older than the others', and lead back here. */
    private func descendants(of ids: [String], except: Set<String>) -> [NodeView] {
        var out: [NodeView] = []
        var queue = ids
        var seen = except.union(ids)
        var next = 0
        while next < queue.count {
            for child in catalogueChildren[queue[next]] ?? [] where seen.insert(child).inserted {
                if let node = own(child)?.node { out.append(node) }
                queue.append(child)
            }
            next += 1
        }
        return out
    }

    /* This folder's children from the catalogue, or nil when the catalogue cannot answer for it. */
    public func catalogueChildren(of folderId: String) -> [Opened]? {
        // An id a family row shared with the own drive's: the catalogue never answers for it (a family root would list the own folder).
        guard catalogueState == .ready, !opened.isAmbiguous(folderId), let folder = own(folderId) else { return nil }
        // Nor for one inside a folder confirmed gone, which keeps its rows until its own tombstones: the server says so.
        if case .removed = standing(of: folder.ref) { return nil }
        // Only what still lives here: an id filed under a folder it has since left is not listed in it.
        return (catalogueChildren[folderId] ?? []).compactMap { own($0) }
            .filter { $0.node.trashedAt == nil && $0.node.parentId == folderId }.sorted(by: Opened.byName)
    }

    /* What this folder holds that doesn't open here, as the feed last had it. */
    func catalogueUnreadable(of folderId: String) -> [UnreadableItem] {
        catalogueClosed.values.filter { $0.parentId == folderId && $0.trashedAt == nil && opened[$0.ref] == nil }
            .map { UnreadableItem($0) }.sorted(by: UnreadableItem.inOrder)
    }

    /* One opened item by id, when this device knows it (the catalogue opens the whole drive). */
    public func openedItem(_ id: String) -> Opened? { opened.ref(for: id).flatMap(trustedRow) }

    /*
     * Everything live in this workspace, for Recent, search and tags: not trashed, and no trashed
     * folder above it. Trashing a folder marks only the folder, so what is inside it is ruled out
     * by its ancestors (the web catalogue's rule). So is what was inside a folder confirmed gone
     * (`removedRows`: deleted for good, or trashed here and not back from the feed yet), which keeps its
     * rows until its own tombstones. A folder only dropped to be read again is climbed past, by where it
     * was last seen. Answers are remembered for the one call.
     */
    public func catalogueAll() -> [Opened] {
        guard catalogueState == .ready, let ws = workspace?.workspaceId else { return [] }
        var live: [String: Bool] = [:]
        func isLive(_ item: Opened) -> Bool {
            if let known = live[item.id] { return known }
            var value = item.node.trashedAt == nil
            // Where a folder was last seen may be older than where the ones held are, and lead back here: no verdict, never a loop.
            live[item.id] = value
            if value {
                switch nearest(item.node.parentId, in: ws) {
                case .held(let folder): value = isLive(folder)
                case .trashed, .gone: value = false
                case .unknown: break
                }
            }
            live[item.id] = value
            return value
        }
        return opened.values.filter { $0.node.workspaceId == ws && isLive($0) }
    }

    /*
     * What changed most recently below the top folder, folders included (as the web's Recent), from the catalogue (`Recents`),
     * with the family folders' indexes: one walk over all of them, so a family file changed after an own one comes first and
     * a folder stands in for what it holds by the same rules on either side.
     */
    public func catalogueRecents(limit: Int = 60) -> Recents? {
        guard catalogueState == .ready else { return nil }
        let found = (catalogueAll() + familyIndexed()).filter { $0.node.parentId != nil && ($0.isFolder || $0.node.currentVersion != nil) }
        return Recents(found, limit: limit) { own($0)?.node.parentId ?? self.familyParent(of: $0) }
    }

    /*
     * Trashed rows, with whether their parent is trashed too; newest first, as the server lists them.
     * One trashed by itself in a folder since deleted for good (`cataloguePurged`, not one only trashed
     * here) can't come back, and isn't listed.
     */
    public func catalogueTrash() -> [(item: Opened, parentTrashed: Bool)]? {
        guard catalogueState == .ready, let ws = workspace?.workspaceId else { return nil }
        return opened.values.filter { $0.node.workspaceId == ws && $0.node.trashedAt != nil && !isPurged($0.node.parentId) }.sorted(by: Opened.byTrashed).map { item in
            (item, item.node.parentId.flatMap { own($0)?.node.trashedAt ?? catalogueClosed[NodeRef(workspaceId: ws, nodeId: $0)]?.trashedAt } != nil)
        }
    }

    /* What is in this account's Trash and doesn't open here: said to be missing, never left out in silence. */
    func catalogueUnreadTrash() -> [UnreadTrash] {
        catalogueClosed.values.filter { $0.trashedAt != nil && !isPurged($0.parentId) }.map { UnreadTrash(id: $0.id, above: []) }
    }

    /* Whether this folder, or one above it, was deleted for good. */
    private func isPurged(_ folder: String?) -> Bool {
        var above = folder
        for _ in 0 ..< 256 {
            guard !cataloguePurged.isEmpty, let id = above else { return false }
            if cataloguePurged.contains(id) { return true }
            above = own(id)?.node.parentId ?? catalogueParents[id]
        }
        return false
    }

    /* A sealed thumbnail trailer from the mirror, or from the server and then kept. */
    func sealedThumbnail(for item: Opened, opened version: OpenedVersion) async throws -> Data? {
        guard let current = item.node.currentVersion else { return nil }
        if let kept = mirror?.thumbnail(current.id) { return kept }
        let urls = try await api.thumbnails(workspaceId: item.node.workspaceId, versionIds: [current.id])
        guard let entry = urls.urls.first, let url = URL(string: entry.url) else { return nil }
        // The range is a fixed tail window (so the store never learns the trailer's length); keep only the trailer at its end.
        let window = try await api.range(url, try thumbnailRange(suite: version.content.suite, plaintextSize: version.content.plaintextSize, thumbnailBytes: version.content.thumbnailBytes))
        let trailer = Data(window.suffix(Int(version.content.thumbnailBytes) + 16))
        mirror?.putThumbnail(current.id, trailer)
        return trailer
    }
}
