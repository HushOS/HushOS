import Foundation
import HushOSClient
import HushOSCore
import os

/*
 * Marks for Instruments' Points of Interest: building the catalogue, and within it the pulls, reading the mirror and
 * opening the rows, each build under its own id. The app marks the whole of opening the drive (DriveStore.loadRoot). The
 * same marks stayed when the catalogue moved to the shared crate, so the two can be timed alike (docs/client-design.md,
 * section 8, "When to stop").
 */
let catalogueMarks = OSSignposter(subsystem: "com.hushos.app", category: .pointsOfInterest)

/*
 * The catalogue, as the web builds one from its mirror: the whole workspace opened in memory, so folders, recents, trash
 * and search answer without a request. Which pages to ask for, what each commit writes, the tree's shape and what in it is
 * live, which rows to open and what changed are the shared crate's (crates/hushos-client, `Feed`): this file answers its
 * steps, opens the rows it names with this account's keys and trust checks, and files what opened where the screens read
 * it. Shared folders live in other workspaces and keep going to the network.
 */
public enum CatalogueState: Equatable, Sendable {
    case idle, building, ready
    case failed(String)
}

extension Vault {
    /*
     * The mirror one session (or read of it) at a time in this process (docs/client-design.md section 2): a crate session
     * holds it from its first step to its report, and the family index's pulls wait their turn too.
     */
    func withFeedTurn<T>(_ body: () async throws -> T) async throws -> T {
        if feedBusy { await withCheckedContinuation { feedWaiting.append($0) } } else { feedBusy = true }
        defer { if feedWaiting.isEmpty { feedBusy = false } else { feedWaiting.removeFirst().resume() } }
        return try await body()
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

    /* The crate's feed for this account's workspace: one for this vault, made once the workspace is known. */
    private func clientFeed(_ workspaceId: String) -> HushOSClient.Feed {
        if let feed = feedClient, feedClientWorkspace == workspaceId { return feed }
        let feed = HushOSClient.Feed(workspaceId: workspaceId)
        feedClient = feed
        feedClientWorkspace = workspaceId
        return feed
    }

    /* What a request's failure is to the crate: whether to keep what this phone has, and say why. */
    private static func failure(_ error: Error) -> HushOSClient.Failure {
        switch error {
        case DriveAPIError.notAuthenticated: .signedOut
        case DriveAPIError.notFound, DriveAPIError.forbidden: .refused
        case is DecodingError: .malformed
        default: .unreachable
        }
    }

    /*
     * One session of the crate's feed, step by step, in the mirror's turn: its report, and the error that stopped a request
     * when one did. Nil when there is no mirror, or the crate refused an answer (a fault here, never the server's).
     */
    private func runFeed(_ workspaceId: String, mark: OSSignpostID) async -> (report: SyncReport, error: Error?)? {
        guard let mirror else { return nil }
        let feed = clientFeed(workspaceId)
        return try? await withFeedTurn {
            var lastError: Error?
            do {
                var step = try feed.begin()
                while true {
                    switch step {
                    case .readState:
                        step = try feed.answer(answer: .state(mirror.state(workspaceId)))
                    case .ask(let since, let limit):
                        let pulling = catalogueMarks.beginInterval("Pull feed", id: mark, "from \(since)")
                        let answer: FeedAnswer
                        do {
                            // Never more than the crate asks for; a test asks for less, as a server may serve.
                            answer = .page(try await api.changesBody(workspaceId: workspaceId, since: since, limit: min(limit, UInt32(clamping: feedPage))))
                        } catch {
                            lastError = error
                            answer = .failed(Self.failure(error))
                        }
                        catalogueMarks.endInterval("Pull feed", pulling)
                        step = try feed.answer(answer: answer)
                    case .commit(let batch):
                        switch mirror.commit(workspaceId, batch) {
                        case .committed: step = try feed.answer(answer: .committed)
                        case .moved: step = try feed.answer(answer: .moved)
                        case .failed: step = try feed.answer(answer: .failed(.storage))
                        }
                    case .readRows:
                        let reading = catalogueMarks.beginInterval("Read mirror", id: mark)
                        let read = mirror.shapes(workspaceId)
                        catalogueMarks.endInterval("Read mirror", reading)
                        step = try feed.answer(answer: read.map { .rows(state: $0.state, rows: $0.rows) } ?? .failed(.storage))
                    case .open(let rows):
                        let filing = catalogueMarks.beginInterval("File catalogue", id: mark, "\(rows.count) rows")
                        let failed = openRows(rows, from: mirror, in: workspaceId)
                        catalogueMarks.endInterval("File catalogue", filing)
                        step = try feed.answer(answer: .opened(failed: failed))
                    case .finished(let report):
                        return (report, lastError)
                    }
                }
            } catch {
                // Never left mid-session: the next one would be refused as busy.
                feed.cancel()
                throw error
            }
        }
    }

    /*
     * Opens the rows the crate names, parents first, each as the change it names: the mirror may hold a newer one by now,
     * which is answered as not opened and comes again with the sync that brings it level. Returns what didn't open.
     */
    private func openRows(_ rows: [OpenRow], from mirror: Mirror, in workspaceId: String) -> [String] {
        var failed: [String] = []
        for wanted in rows {
            guard let held = mirror.row(workspaceId, wanted.id), held.changeSeq == wanted.changeSeq, file(held.node) else {
                failed.append(wanted.id)
                continue
            }
        }
        return failed
    }

    /*
     * Opens a row into the catalogue and files it under its folder; false when it doesn't open. One that doesn't is kept as
     * that (`catalogueClosed`): its folder shows it, and what is kept of it stays.
     */
    private func file(_ row: NodeView) -> Bool {
        guard let ws = workspace?.workspaceId.lowercased(), row.workspaceId.lowercased() == ws else { return false }
        // Moved since it was filed: out of the folder it left.
        if let was = recordedParent(row.id), was != row.parentId { catalogueChildren[was]?.remove(row.id) }
        opened[row.ref] = nil
        catalogueParents[row.id] = row.parentId
        do { _ = try open(row) } catch {
            if error is IdCollision { return false }
            catalogueClosed[row.ref] = row
            // The feed has it: trashed or not is its row's to say now, never an earlier trash made here.
            removedRows.remove(row.ref)
            return false
        }
        if let parent = row.parentId {
            rememberParent(row.id, parent: parent)
            catalogueChildren[parent, default: []].insert(row.id)
        }
        return true
    }

    /*
     * What a report says to the screens: every item that changed, and the folders it left and entered. Something deleted
     * for good leaves (`removedRows`); so does what was inside a folder deleted for good, never dropped from the mirror until
     * its own deletion comes. What waits for a folder this phone hasn't been told of isn't shown, and isn't gone either.
     */
    private func settle(_ report: SyncReport, in workspaceId: String) -> Set<String> {
        var touched: Set<String> = []
        for change in report.changes {
            touched.insert(change.id)
            if let parent = change.was?.parent { touched.insert(parent) }
            if let parent = change.now?.parent { touched.insert(parent) }
            guard let now = change.now else {
                if let parent = recordedParent(change.id) { catalogueChildren[parent]?.remove(change.id) }
                remove(change.id, in: workspaceId)
                cataloguePurged.insert(change.id)
                continue
            }
            switch now.standing {
            case .gone: remove(change.id, in: workspaceId)
            case .waiting: opened[NodeRef(workspaceId: workspaceId, nodeId: change.id)] = nil
            case .live, .trashed, .inTrash: break
            }
        }
        return touched
    }

    /*
     * Rows this process opened that the crate's tree doesn't hold, though the mirror has passed where they last changed, are
     * gone: a tree built for the first time names no deletion (`SyncReport.built`). One changed after the cursor (a write
     * landing meanwhile), or without a sequence, stays.
     */
    private func letGo(below cursor: UInt64, in workspaceId: String, feed: HushOSClient.Feed) {
        for (id, item) in opened.values(in: workspaceId) {
            guard let seq = item.node.changeSeq, seq >= 0, UInt64(seq) <= cursor, feed.place(id: id) == nil else { continue }
            remove(id, in: workspaceId)
        }
    }

    /*
     * Builds the catalogue for this account's workspace; a second call while ready is free. Returns whether the feed was
     * pulled to its end: false when the tree opened from the phone alone, or nothing was built.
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

    private func performBuild() async -> Bool {
        guard let mirror else { return false }
        let mark = catalogueMarks.makeSignpostID()
        let building = catalogueMarks.beginInterval("Build catalogue", id: mark, "with its own pull")
        defer { catalogueMarks.endInterval("Build catalogue", building) }
        catalogueState = .building
        let workspaceId: String
        do { workspaceId = try await loadWorkspace().workspaceId } catch {
            catalogueState = .failed(ErrorWords.say(error) ?? ErrorWords.generic)
            return false
        }
        // One workspace per device: another account's tree is not kept beside this one.
        for other in mirror.workspaces() where other != workspaceId { mirror.clear(other) }
        guard let (report, error) = await runFeed(workspaceId, mark: mark) else {
            catalogueState = .failed(ErrorWords.generic)
            return false
        }
        // Nothing on this phone yet and the server out of reach, or a session that ended: no tree to show.
        if let failure = report.failure, !report.reachedHead,
           failure == .signedOut || failure == .refused || mirror.state(workspaceId).cursor == 0 {
            catalogueState = .failed(error.flatMap { ErrorWords.say($0) } ?? ErrorWords.generic)
            return false
        }
        if report.built {
            letGo(below: mirror.state(workspaceId).cursor, in: workspaceId, feed: clientFeed(workspaceId))
        } else {
            // Over a catalogue already built, what differs is owed to the next sync (`takeOwed`).
            catalogueOwed.formUnion(settle(report, in: workspaceId))
        }
        catalogueState = .ready
        return report.reachedHead
    }

    /*
     * Pulls what changed since the tree stands and files it; returns the ids that changed, or nil when the server was not
     * asked because the catalogue was still being built or had to open from the phone alone.
     */
    @discardableResult
    public func sync() async throws -> Set<String>? {
        guard catalogueState == .ready, mirror != nil else {
            return await buildCatalogue() ? takeOwed() : nil
        }
        let workspaceId = try await loadWorkspace().workspaceId
        let mark = catalogueMarks.makeSignpostID()
        guard let (report, error) = await runFeed(workspaceId, mark: mark) else {
            throw DriveAPIError.transport("HushOS is catching up with a change. Try again.")
        }
        let touched = takeOwed().union(settle(report, in: workspaceId))
        if report.failure != nil, !report.reachedHead {
            // Told with the next sync: this one says it didn't reach the server.
            catalogueOwed.formUnion(touched)
            throw error ?? DriveAPIError.transport("HushOS is catching up with a change. Try again.")
        }
        return touched
    }

    /* What builds over a built catalogue found different and no sync has returned yet; returned once. */
    private func takeOwed() -> Set<String> {
        defer { catalogueOwed = [] }
        return catalogueOwed
    }

    /* Where an own row was filed, whether it opens here or not. */
    private func recordedParent(_ id: String) -> String? {
        guard let ws = workspace?.workspaceId else { return nil }
        return own(id)?.node.parentId ?? catalogueClosed[NodeRef(workspaceId: ws, nodeId: id)]?.parentId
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
