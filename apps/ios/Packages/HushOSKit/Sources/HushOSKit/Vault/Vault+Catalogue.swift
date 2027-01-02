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
 * and search answer without a request. The tree is the shared crate's alone (crates/hushos-client, `Feed`): which pages to
 * ask for, what each commit writes, what is inside what, what is live, trashed or gone, and which rows to open. This file
 * answers its steps, opens the rows it names with this account's keys and trust checks, keeps what opened by id
 * (`opened`, and `catalogueClosed` for what didn't), tells the crate what this device's own writes did (`noteWrite`,
 * `remove`), and asks it everything else. Shared folders live in other workspaces and keep going to the network.
 */
extension HushOSClient.Standing {
    /* In a folder or in the trash: what the app may list. */
    var isShown: Bool { self == .live || self == .trashed || self == .inTrash }
}

public enum CatalogueState: Equatable, Sendable {
    case idle, building, ready
    case failed(String)
}

/* What a page of the feed says of the drive beside its rows, which the crate reads. */
private struct FeedSays: Decodable {
    var kept: Bool?
    var replaced: Bool?
    var head: Int?
}

extension Vault {
    /*
     * The mirror one session (or read of it) at a time in this process (docs/client-design.md section 2): a crate session
     * holds it from its first step to its report, and the family index's pulls wait their turn too. So does every write,
     * from preparing to its answer (`writing`): no write takes a key while a session's rows are half opened, and no session
     * opens rows while a write holds keys it took. A write's own pull, inside it, holds the same turn.
     */
    func withFeedTurn<T>(_ body: () async throws -> T) async throws -> T {
        if Self.feedTurns.contains(serial) { return try await body() }
        await takeFeedTurn()
        defer { releaseFeedTurn() }
        return try await Self.$feedTurns.withValue(Self.feedTurns.union([serial])) { try await body() }
    }

    private func takeFeedTurn() async {
        if feedBusy { await withCheckedContinuation { feedWaiting.append($0) } } else { feedBusy = true }
    }

    private func releaseFeedTurn() {
        if feedWaiting.isEmpty { feedBusy = false } else { feedWaiting.removeFirst().resume() }
    }

    /*
     * Inside a write's turn, `body` without it: what moves an upload's bytes, or seals them under the upload's own content key,
     * and reads no node or folder key from the catalogue. A sync, or the launch's build, goes ahead meanwhile, and the write
     * takes the turn again before it goes on (its completion). Nothing in `body` may take a key from the catalogue.
     */
    func outsideWriteTurn<T>(_ body: () async throws -> T) async throws -> T {
        guard holdsFeedTurn else { return try await body() }
        releaseFeedTurn()
        let outcome: Result<T, Error>
        do {
            outcome = .success(try await Self.$feedTurns.withValue(Self.feedTurns.subtracting([serial])) { try await body() })
        } catch {
            outcome = .failure(error)
        }
        await takeFeedTurn()
        return try outcome.get()
    }

    /* The vaults whose feed turn this task holds (`withFeedTurn`). */
    @TaskLocal static var feedTurns: Set<UInt64> = []

    /* Whether this task holds this vault's feed turn. */
    var holdsFeedTurn: Bool { Self.feedTurns.contains(serial) }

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
        guard let ws = shownWorkspace?.workspaceId else { return nil }
        return opened[NodeRef(workspaceId: ws, nodeId: id)]
    }

    /* The crate's feed for this account's workspace: one for this vault, made once the workspace is known. */
    private func clientFeed(_ workspaceId: String) -> HushOSClient.Feed {
        if let feed = feedClient, feedClientWorkspace == workspaceId { return feed }
        let feed = HushOSClient.Feed(workspaceId: workspaceId)
        feedClient = feed
        feedClientWorkspace = workspaceId
        feedHasTree = false
        catalogueWhole = false
        return feed
    }

    /* The crate's feed when its tree can answer for the own workspace: built, and for this account. */
    var catalogueFeed: HushOSClient.Feed? {
        guard !isOver, catalogueState == .ready, feedHasTree, let feed = feedClient,
              feedClientWorkspace?.lowercased() == shownWorkspace?.workspaceId.lowercased() else { return nil }
        return feed
    }

    /*
     * The crate's feed when a folder may be listed from its tree: built and whole, for this account, and ready or still
     * opening this device's copy. A folder answers once the folders above it and what it holds are open (`catalogueChildren`),
     * before the rest is; search, Recent's whole list and the Trash wait for all of it (`catalogueFeed`).
     */
    private var listingFeed: HushOSClient.Feed? { catalogueWhole ? openingFeed : nil }

    /* The same, also of a tree that lacks some: for one row that is there, not for what isn't. */
    var openingFeed: HushOSClient.Feed? {
        guard !isOver, catalogueState == .ready || catalogueState == .building, feedHasTree, let feed = feedClient,
              feedClientWorkspace?.lowercased() == shownWorkspace?.workspaceId.lowercased() else { return nil }
        return feed
    }

    /* Wakes whoever waits for rows to open: a batch was opened, or the build moved on. */
    func tellOpening() {
        let waiting = openingWaiters
        openingWaiters = []
        for waiter in waiting { waiter.resume() }
    }

    /*
     * What `check` answers, as soon as it does: asked again after every batch of rows the build opens from this device, until
     * it is done with them (ready) or stopped. Nil when it never answers by then.
     */
    func whileOpening<T>(_ check: () -> T?) async -> T? {
        while true {
            if let found = check() { return found }
            guard catalogueState == .building, catalogueBuilding != nil else { return nil }
            await withCheckedContinuation { openingWaiters.append($0) }
        }
    }

    /*
     * The own drive's rows came from this device's copy and no pull has reached the server's head since. The rows of a drive
     * refused and served again too: their tree is gone, and keys may have changed meanwhile.
     */
    var rowsAheadOfServer: Bool { (feedHasTree || rowsOutlivedTree) && !catalogueCaughtUp }

    /*
     * Before a write prepares anything: the workspace as the server has it (never the copy kept here), and the own drive's
     * rows brought to the server's head. A row opened from this device's copy may carry a key another device replaced
     * meanwhile: a move that wraps that key under its new folder is refused by the epoch it names, but a server from before
     * that check would write it, and what is inside could never be opened again. The build's pull, or a pull of its own that
     * leaves what it changed owed to the screens' next sync, whatever became of the build: one that stopped is no reason to
     * refuse while the server answers, and a server that refuses says so itself. One that doesn't get there refuses the write
     * before it is prepared (`CatchingUp`): nothing was sent. `again`: pulled though it was before, for what has to know what
     * the drive holds now.
     */
    func catchUpBeforeWriting(again: Bool = false) async throws {
        _ = try await loadWorkspace()
        // Only the server's answer: a copy kept here (out of reach) may hold a grant the server has replaced.
        guard workspace != nil else { throw notCaughtUp() }
        var read = !again
        if again || rowsAheadOfServer, mirror != nil, let workspaceId = workspace?.workspaceId,
           let (report, error, feed) = try await withdrawingIfEnded(of: workspaceId, { try await runFeed(workspaceId, mark: catalogueMarks.makeSignpostID()) }) {
            catalogueOwed.formUnion(settle(report, in: workspaceId))
            if feedClient === feed {
                // The tree of a drive served again after a refusal: said once by the crate, so it is taken here as a build does.
                if report.built {
                    feedHasTree = true
                    if !report.partial { letGoOfRowsGone(from: feed, in: workspaceId, by: mirror?.state(workspaceId)?.cursor ?? 0) }
                }
                catalogueWhole = !report.partial
                if report.failure == nil, report.reachedHead {
                    catalogueCaughtUp = true
                    read = true
                }
            }
            // A session that ended, an account refused, a server too old: said as that, never as something to try again, and
            // this device's copy goes.
            if let failure = report.failure, failure == .signedOut || failure == .refused || failure == .outdated {
                let ended = Self.error(of: failure, thrown: error)
                withdrawCatalogue(because: ended, of: workspaceId)
                throw ended
            }
        }
        // Out of reach, or the pull broke off: nothing was sent, and the write may be tried again (`Resumable.retryable`).
        if rowsAheadOfServer || !read { throw notCaughtUp() }
    }

    /* What refuses a write that waits for the server's word: what it had to go by may also be gone with the session, and is then said as that. */
    func notCaughtUp() -> any Error {
        do { try refuseEndedSession() } catch { return error }
        return CatchingUp()
    }

    /* A folder of the own drive on screen: the feed opens it, the folders above it and what it holds before the rest. */
    func want(_ folderId: String) {
        wantedFolders.removeAll { $0 == folderId }
        wantedFolders.append(folderId)
        if wantedFolders.count > 8 { wantedFolders.removeFirst(wantedFolders.count - 8) }
        feedClient?.want(folder: folderId)
        openWanted = true
    }

    /*
     * Tells a feed about to open this device's copy what the screens show first: the top folder and the folders shown since,
     * the newest first. Recent's rows are picked as the tree is read (`runFeed`, `.readRows`).
     */
    private func wantFirst(_ feed: HushOSClient.Feed) {
        if let root = shownWorkspace?.root?.id { feed.want(folder: root) }
        for id in wantedFolders { feed.want(folder: id) }
        recentPicked = nil
        openWanted = true
    }

    /*
     * What a request's failure is to the crate: whether to keep what this phone has, and say why. By status as well as by
     * the server's code: a refusal from something in front of the server carries none.
     */
    /*
     * The one way a refusal or a session's end, heard anywhere (the workspace's read, a pull, a write's catch-up, a check
     * between batches), takes this device's copy away: the catalogue stops answering, the screens are told once
     * (`takeCatalogueWithdrawn`), a server too old is said once, a sync waiting for the build hears why, and a build under
     * way never marks itself ready after it (`catalogueWithdrawals`). A refusal takes the copy off the disk as well, first
     * (`letGoOfRefused`): `workspaceId` is the drive whose feed was refused, nil when the workspace itself was. Nothing else
     * may decide this.
     */
    func withdrawCatalogue(because error: Error, of workspaceId: String? = nil) {
        letGoOfRefused(workspaceId, because: error)
        stopCatalogue(because: error)
    }

    /* Of the copy on the disk it takes nothing. */
    func stopCatalogue(because error: Error) {
        catalogueWithdrawals &+= 1
        // On a vault superseded here, a sync waiting for the build hears a cancellation, never the session's end: the
        // session stored now is another's, and nothing refused it.
        catalogueBuildError = copySession.stands ? error : CancellationError()
        catalogueCaughtUp = false
        if Self.failure(error) == .outdated || Self.outdated(error) { catalogueBlocked = ErrorWords.say(error) ?? ErrorWords.generic }
        savedWorkspace = nil
        catalogueState = .failed(ErrorWords.say(error) ?? ErrorWords.generic)
        // Told once for each time the catalogue could be drawn from: a second withdrawal before anything built again is the same one.
        if !catalogueWithdrawalTold { catalogueWithdrawn = true }
        catalogueWithdrawalTold = true
        catalogueRedrawOwed = true
    }

    /* `body`, with a refusal or a session's end it throws withdrawing this device's copy first. */
    private func withdrawingIfEnded<T>(of workspaceId: String, _ body: () async throws -> T) async throws -> T {
        do { return try await body() } catch {
            if Self.ends(error) { withdrawCatalogue(because: error, of: workspaceId) }
            throw error
        }
    }

    /*
     * The own drive's feed asked for outside a session of it (the changes Finder and the Files app take, what they look up as
     * they save, Recent before the catalogue): a refusal withdraws this device's copy as one a session hears does. The app may
     * stay closed for days beside a Finder that asks every minute.
     */
    func ownChanges(_ workspaceId: String, since cursor: Int, limit: Int = 500) async throws -> ChangeFeed {
        do { return try await api.changes(workspaceId: workspaceId, since: cursor, limit: limit, certain: true) } catch {
            guard Self.failure(error) == .refused else { throw error }
            let refused = DriveAPIError.notFound(DriveAPIError.unloaded)
            withdrawCatalogue(because: refused, of: workspaceId)
            throw refused
        }
    }

    /* A refusal or a session's end, as against a network that may come back: what withdraws this device's copy. */
    static func ends(_ error: Error) -> Bool {
        let failure = failure(error)
        return failure == .signedOut || failure == .refused || outdated(error)
    }

    private static func outdated(_ error: Error) -> Bool {
        if case DriveAPIError.server(426, _) = error { return true }
        return false
    }

    /* Signed out here, or a 401 anywhere: nothing of this device's copy may be taken in or shown under it. */
    func sessionEnded() -> (any Error)? {
        if isOver { return SessionOver() }
        return copySession.stands && !SessionVerdicts.isOut(session) ? nil : DriveAPIError.notAuthenticated(session: session.tag)
    }

    /*
     * Before a read asks the server, and before each further page: refused once the session is out, so a vault whose session
     * ended here (a sign-out, another session adopted), which the server's gate knows nothing of, sends nothing. The
     * catalogue's nil is a cache miss only while the session stands. Ended here, the vault was superseded (another session
     * adopted, a sign-out), and the read is given up as cancelled, whatever is also recorded of its session: said as a 401 it
     * would end whatever session is stored now (the one being adopted), which nothing refused. Out only by a recorded
     * verdict, it is the session's end. The first refusal withdraws what was drawn.
     *
     * Also for a catch that turns any error into a refusal with words (the guards', the marks', `CatchingUp`): first, so the
     * end is said as the end, for which no screen shows a word.
     */
    func refuseEndedSession() throws {
        try standing()
        guard sessionEnded() != nil else { return }
        _ = catalogueStands()
        if !copySession.stands { throw CancellationError() }
        throw DriveAPIError.notAuthenticated(session: session.tag)
    }

    /* Throws the server's refusal of the drive when one was heard, by any request, since `count` (`driveRefusals`) was read. */
    func refuseRefused(since count: UInt64) throws {
        if count != driveRefusals, let lastRefusal { throw lastRefusal }
    }

    /*
     * Whether the catalogue may answer a read now. Not once the session is out, however that was heard: ended, removed or
     * suspended in any process (the app's session check, Files' or Finder's, a 401 anywhere), or signed out here; nor once
     * another process heard the server refuse the drive. The first read after it withdraws what was drawn
     * (`withdrawCatalogue`), so the screens let go of it (docs/fast-open-design.md, rule 9).
     */
    func catalogueStands() -> Bool {
        guard let ended = sessionEnded() else {
            return !((catalogueState == .ready || catalogueState == .building) && refusedElsewhere())
        }
        if catalogueState == .ready || catalogueState == .building { withdrawCatalogue(because: ended) }
        return false
    }

    /* The own drive's rows are all here and were pulled to the server's head since: what isn't among them isn't in the drive. */
    var catalogueStandsWhole: Bool { catalogueStands() && catalogueWhole && catalogueCaughtUp && !catalogueOpening && catalogueFeed != nil }

    /*
     * What an error of the drive's two routes, its workspace and its feed, says of the drive. They refuse it with a 404 alone:
     * a 403 there is about the session (a second step that is due), and takes nothing.
     */
    static func failure(_ error: Error) -> HushOSClient.Failure {
        switch error {
        case DriveAPIError.notAuthenticated, is SessionOver: .signedOut
        case DriveAPIError.notFound, DriveAPIError.server(404, _): .refused
        case DriveAPIError.server(401, _): .signedOut
        // Said by the server before it reads anything: trying again won't mend it.
        case DriveAPIError.server(426, _): .outdated
        case is DecodingError: .malformed
        default: .unreachable
        }
    }

    /* What a session that failed without a request's error says: a server too old for this app is told as that. */
    static func error(of failure: HushOSClient.Failure?, thrown: Error?) -> Error {
        if let thrown { return thrown }
        if failure == .outdated {
            return DriveAPIError.server(426, AppUpdate.serverTooOld)
        }
        return DriveAPIError.transport("HushOS is catching up with a change. Try again.")
    }

    /*
     * Listed afresh: what this vault opened that the first whole tree no longer shows where it can be, and the mirror (at
     * `cursor`) has passed, is let go of: deleted meanwhile, or under a folder that was. A listing's from before the tree, or a
     * batch's of a session that ended without a report. One changed past the mirror (a write landing since) stays.
     */
    private func letGoOfRowsGone(from feed: HushOSClient.Feed, in workspaceId: String, by cursor: UInt64) {
        let shown = Set([HushOSClient.Standing.live, .trashed, .inTrash].flatMap { feed.all(standing: $0) }.map { $0.lowercased() })
        for item in opened.values(in: workspaceId).values where !shown.contains(item.node.id.lowercased()) {
            let id = item.node.id
            guard let seq = item.node.changeSeq, seq >= 0, UInt64(seq) <= cursor else { continue }
            let place = feed.place(id: id)
            let ref = NodeRef(workspaceId: workspaceId, nodeId: id)
            opened[ref] = nil
            if place?.standing != .waiting { removedRows.insert(ref) }
            catalogueOwed.insert(id)
        }
    }

    /*
     * One session of the crate's feed, step by step, in the mirror's turn: its report, and the error that stopped a request
     * when one did. Nil when there is no mirror, or the crate refused an answer (a fault here, never the server's).
     */
    private func runFeed(_ workspaceId: String, mark: OSSignpostID, building: Bool = false) async throws -> (report: SyncReport, error: Error?, feed: HushOSClient.Feed)? {
        guard let mirror else { return nil }
        let feed = clientFeed(workspaceId)
        // What stopped a session is thrown as it is: a 401 between batches is the session's end, never a network's.
        return try await withFeedTurn {
            // A build reads this device's copy again. From here, in its turn, never from when it was asked for: a write under way
            // holds the turn, its rows are still the server's, and its next request would be refused.
            if building { catalogueCaughtUp = false }
            let emptied = emptyings
            var lastError: Error?
            let decoder = JSONDecoder()
            // The workspace key as the next batch was chosen: one that changed since leaves that batch's failures to retry.
            var chosenUnder = workspaceKeyChanges
            // Rows of this session still to open: what the catalogue lists may lack them meanwhile (`catalogueTrash`).
            defer { catalogueOpening = false }
            // The drive refused meanwhile, by another request (the workspace's read): the session ends with that refusal, so
            // a page that was out isn't written back over a copy that has just gone, nor the drive asked for again.
            let refusals = driveRefusals
            // The same for every process, as the mirror was read (`Mirror.commit`).
            var asked: Int?
            let refused = mirror.refused(workspaceId)
            do {
                var step = try feed.begin()
                while true {
                    try refuseRefused(since: refusals)
                    switch step {
                    case .readState:
                        // Not from rows of a refused copy the disk still holds: they go first.
                        let gone = refusedCopyGone()
                        // Nor is a refusal another process heard stepped over: what is open here goes before its count is taken.
                        if refusedElsewhere() { try refuseRefused(since: refusals) }
                        if gone, refusalsRead == nil { refusalsRead = mirror.driveRefusals }
                        asked = gone ? refusalsRead : nil
                        let state = asked == nil ? nil : mirror.state(workspaceId)
                        step = try feed.answer(answer: state.map { .state($0) } ?? .failed(.storage))
                    case .ask(let since, let limit):
                        // Superseded here (another session adopted, a sign-out): nothing more is asked under it, and what was
                        // drawn is withdrawn (`refuseEndedSession`).
                        if !copySession.stands { try refuseEndedSession() }
                        let pulling = catalogueMarks.beginInterval("Pull feed", id: mark, "from \(since)")
                        let answer: FeedAnswer
                        do {
                            // Never more than the crate asks for; a test asks for less, as a server may serve.
                            let body = try await api.changesBody(workspaceId: workspaceId, since: since, limit: min(limit, UInt32(clamping: feedPage)))
                            if let said = try? decoder.decode(FeedSays.self, from: Data(body.utf8)) { heard(kept: said.kept, replaced: said.replaced, head: said.head, of: workspaceId) }
                            answer = .page(body)
                        } catch {
                            lastError = error
                            answer = .failed(Self.failure(error))
                        }
                        catalogueMarks.endInterval("Pull feed", pulling)
                        step = try feed.answer(answer: answer)
                    case .commit(let batch):
                        // A body this app can't read is refused before it is kept, as the whole page was before the crate:
                        // kept, it would stand at the cursor with nothing to open, and never come again.
                        if batch.puts.contains(where: { put in put.body.map { (try? decoder.decode(NodeView.self, from: Data($0.utf8))) == nil } ?? false }) {
                            step = try feed.answer(answer: .failed(.malformed))
                            continue
                        }
                        // Nor kept: the mirror is the next session's now. Written under the copies' lock while the session stands,
                        // so an account's end, and the wipe after it, come before or after the batch, never between its check
                        // and its write.
                        if let beforeMirrorCommit { await beforeMirrorCommit() }
                        try refuseRefused(since: refusals)
                        guard let committed = copySession.whileOpen({ mirror.commit(workspaceId, batch, asked: asked) }) else {
                            try refuseEndedSession()
                            throw CancellationError()
                        }
                        switch committed {
                        case .committed: step = try feed.answer(answer: .committed)
                        case .moved: step = try feed.answer(answer: .moved)
                        // This account's drive is never let go of as a family's folder is.
                        case .failed, .letGo: step = try feed.answer(answer: .failed(.storage))
                        }
                    case .readRows:
                        let reading = catalogueMarks.beginInterval("Read mirror", id: mark)
                        // A first tree: Recent's rows by the server's times, more than its 60 (`recentPick`) as folders stand in for
                        // what they hold and the trashed fall out, read with the rows so they are of the same mirror.
                        let read = mirror.shapes(workspaceId, recent: feedHasTree ? 0 : recentPick)
                        catalogueMarks.endInterval("Read mirror", reading)
                        if let picked = read?.recent { recentPicked = picked }
                        // The Trash with it when a screen waits for that: the feed holds one such list. No more than a thousand
                        // of it, as these open ahead of everything, on the actor.
                        let trashed: [String] = trashWanted && !feedHasTree ? (read?.rows ?? []).lazy.filter(\.trashed).prefix(1_000).map(\.id) : []
                        if let first = read?.recent.map({ $0.ids + trashed }) ?? (trashed.isEmpty ? nil : Array(trashed)) {
                            feed.wantRows(ids: first)
                            openWanted = true
                        }
                        step = try feed.answer(answer: read.map { .rows(state: $0.state, rows: $0.rows) } ?? .failed(.storage))
                        chosenUnder = workspaceKeyChanges
                        // The tree, read whole from this device before its rows open: a folder lists from it as soon as its
                        // rows are open (`listingFeed`), before the session's report.
                        if !feedHasTree, case .open = step, feed.whole() {
                            feedHasTree = true
                            catalogueWhole = true
                        }
                    case .open(let rows):
                        // Signed out here, or a 401 anywhere, since the last batch: nothing more opens under it.
                        if let ended = sessionEnded() { throw ended }
                        catalogueOpening = true
                        let filing = catalogueMarks.beginInterval("File catalogue", id: mark, "\(rows.count) rows")
                        let failed = try await openCatalogueRows(rows, from: mirror, in: workspaceId)
                        catalogueMarks.endInterval("File catalogue", filing)
                        // The disk didn't answer: none of them was tried, so none is answered as failed. They stay to open next time.
                        guard let failed else { throw DriveAPIError.transport("HushOS couldn't read this phone's copy of your drive. Try again.") }
                        step = try feed.answer(answer: .opened(failed: failed))
                        // Chosen under a workspace key the server's answer has replaced since: what failed may have failed for want
                        // of a folder reopened meanwhile, so it is tried again, and told, rather than taken for unreadable.
                        if chosenUnder != workspaceKeyChanges, !failed.isEmpty {
                            feed.reopen(ids: failed)
                            catalogueOwed.formUnion(failed)
                        }
                        chosenUnder = workspaceKeyChanges
                        // A folder or Recent waiting for these may answer now, and a folder shown meanwhile goes ahead of
                        // the next batch (`want`): this actor's other callers get their turn between batches.
                        tellOpening()
                        if let afterOpenBatch { await afterOpenBatch() }
                        await Task.yield()
                    case .finished(let report):
                        catalogueOpening = false
                        // A 401 that came while the last page or batch was out: the report isn't taken in under it.
                        if let ended = sessionEnded() { throw ended }
                        // Caught up only while the last session got to the end: the caller says so once it did.
                        if report.failure != nil || !report.reachedHead { catalogueCaughtUp = false } else {
                            emptyingsPulled = emptied
                            mirror.settle(workspaceId, refused, gate: copyGate(familyWorkspace: nil))
                        }
                        return (report, lastError, feed)
                    }
                }
            } catch {
                // Never left mid-session: the next one would be refused as busy. The tree may have taken changes whose rows
                // never opened: no longer caught up, so the next write pulls first.
                feed.cancel()
                catalogueCaughtUp = false
                throw error
            }
        }
    }

    /*
     * What a report says to the screens: every item that changed, and the folders it left and entered. What no longer stands
     * where it can be shown (deleted, under a folder deleted for good, waiting for its folder) is let go of; what didn't open
     * as it is now never answers as an older copy.
     */
    private func settle(_ report: SyncReport, in workspaceId: String) -> Set<String> {
        var touched: Set<String> = []
        for change in report.changes {
            touched.insert(change.id)
            if let parent = change.was?.parent { touched.insert(parent) }
            if let parent = change.now?.parent { touched.insert(parent) }
            let ref = NodeRef(workspaceId: workspaceId, nodeId: change.id)
            guard let now = change.now, now.standing.isShown else {
                opened[ref] = nil
                photoNews.gone(ref.nodeId)
                catalogueClosed[ref] = nil
                // Deleted, or under a folder deleted for good: Info closes on it (`removedRows`). One only waiting may come back.
                if change.now?.standing != .waiting { removedRows.insert(ref) }
                // No longer held: deleted, or left out by a refill. Only says the id was this drive's (`Offline`), never that it is gone.
                if change.now == nil { feedDeleted.insert(ref.nodeId) }
                continue
            }
            // A folder's own row may have come before, with a listing: only now does the tree have it where it is, with what is inside.
            if let was = change.was, was.parent != now.parent || was.standing != now.standing, opened[ref]?.isFolder != false {
                photoNews.everything()
            } else {
                photoNews.file(ref.nodeId)
            }
            if !now.opened, let have = opened[ref]?.node.changeSeq, have < 0 || UInt64(have) <= now.changeSeq { opened[ref] = nil }
        }
        return touched
    }

    /*
     * Tells the crate a row this device's write got back and opened, so lists answer with it at once and an older page
     * landing after it never takes it back. Only the own workspace's, and only once its tree is built.
     */
    func noteWrite(_ node: NodeView) {
        guard let feed = feedClient, feedHasTree, node.workspaceId.lowercased() == feedClientWorkspace?.lowercased(),
              let seq = node.changeSeq, seq >= 0 else { return }
        // Owed to the next sync's lists (search, Recent, kept copies): the feed bringing the same change later says nothing new.
        catalogueOwed.insert(node.id)
        if let was = feed.place(id: node.id)?.parent { catalogueOwed.insert(was) }
        if let parent = node.parentId { catalogueOwed.insert(parent) }
        let refused = feed.note(rows: [RowShape(id: node.id, parent: node.parentId, kind: node.isFolder ? .folder : .file,
                                                changeSeq: UInt64(seq), trashed: node.trashedAt != nil, keyEpoch: node.keyEpoch)])
        // A late answer for something the feed has deleted since: never kept here either.
        for id in refused {
            let ref = NodeRef(workspaceId: node.workspaceId, nodeId: id)
            opened[ref] = nil
            photoNews.gone(id.lowercased())
            removedRows.insert(ref)
        }
    }

    /*
     * Tells the crate a write of this device's took this out of view: put in the trash (`trashed`: a file trashed by itself
     * inside stays in the Trash), or deleted for good or moved to another drive.
     */
    func hideWrite(_ ref: NodeRef, as hiding: Hiding) {
        guard let feed = feedClient, ref.workspaceId == feedClientWorkspace?.lowercased() else { return }
        defer { photoMoved(ref) }
        switch hiding {
        case .trashed: feed.trash(ids: [ref.nodeId])
        case .gone: feed.hide(ids: [ref.nodeId])
        case .withFolder: break
        }
    }

    /* Takes `hideWrite` back: what took it out of view was undone here (a restore) before the feed said anything. */
    func unhideWrite(_ ref: NodeRef) {
        guard let feed = feedClient, ref.workspaceId == feedClientWorkspace?.lowercased() else { return }
        feed.unhide(ids: [ref.nodeId])
        photoMoved(ref)
    }

    /*
     * Builds the catalogue for this account's workspace; a second call while ready is free. Returns whether the feed was
     * pulled to its end: false when the tree opened from the phone alone, or nothing was built. A build over this device's
     * copy opens that first (`openCatalogue` returns then) and then pulls what changed since, as a sync would.
     */
    @discardableResult
    public func buildCatalogue() async -> Bool {
        if let running = catalogueBuilding {
            // Someone else started it: wait until it is done, so callers can rely on the state after this returns.
            _ = await running.value
            return false
        }
        if catalogueState == .ready { return false }
        return await startBuild().value
    }

    /*
     * Builds the catalogue as far as this device's copy takes it, and returns once it is ready to answer (or failed), before
     * the server is asked. Returns whether the build is still pulling what changed since: the screens' syncs wait for that.
     */
    @discardableResult
    public func openCatalogue() async -> Bool {
        if catalogueState != .ready, catalogueBuilding == nil { _ = startBuild() }
        _ = await whileOpening { catalogueState == .building ? nil : true }
        return catalogueBuilding != nil
    }

    /* The build, begun once: callers that arrive meanwhile wait for the same one. Building from here, so they wait. */
    private func startBuild() -> Task<Bool, Never> {
        if let running = catalogueBuilding { return running }
        // A vault superseded here builds nothing: no request, nothing written to the mirror the next session reads; what was
        // drawn from it is withdrawn.
        guard copySession.stands else {
            _ = catalogueStands()
            return Task { false }
        }
        if mirror != nil { catalogueState = .building }
        let build: Task<Bool, Never> = BackupTurn.apart {
            Task {
                let pulled = await self.performBuild()
                self.catalogueBuilding = nil
                self.tellOpening()
                return pulled
            }
        }
        catalogueBuilding = build
        return build
    }

    private func performBuild() async -> Bool {
        guard let mirror else { return false }
        let mark = catalogueMarks.makeSignpostID()
        // From the start to a catalogue that answers: this device's copy opened, or the server's pulled when there is none.
        let building = catalogueMarks.beginInterval("Build catalogue", id: mark)
        var ended = false
        func endBuilding() {
            if !ended { catalogueMarks.endInterval("Build catalogue", building) }
            ended = true
        }
        defer { endBuilding() }
        catalogueState = .building
        catalogueBuildError = nil
        let workspaceId: String
        // The copy kept here may answer for the workspace: the catalogue only draws from it (`displayWorkspace`).
        do { workspaceId = try await displayWorkspace().workspaceId } catch {
            catalogueState = .failed(ErrorWords.say(error) ?? ErrorWords.generic)
            return false
        }
        // One drive per device: another account's tree is not kept beside this one, only this account's family folders. Not from a vault superseded while the
        // workspace was read: the mirror is the next session's, and nothing of it is cleared from here (under the copies'
        // lock, so the account's end comes before or after, never between).
        let cleared: Void? = copySession.whileOpen {
            for other in mirror.workspaces() where other != workspaceId && !mirror.isFamily(other) { mirror.clear(other) }
        }
        guard cleared != nil else {
            catalogueState = .failed(ErrorWords.generic)
            return false
        }
        // Built before, and stopped since (a key change dropped rows it had opened): those are opened again, and owed to the screens.
        let feed = clientFeed(workspaceId)
        if feedHasTree {
            let dropped = [HushOSClient.Standing.live, .trashed, .inTrash].flatMap { feed.all(standing: $0) }.filter { id in
                own(id) == nil && catalogueClosed[NodeRef(workspaceId: workspaceId, nodeId: id)] == nil
            }
            feed.reopen(ids: dropped)
            catalogueOwed.formUnion(dropped)
            catalogueOwed.formUnion(dropped.compactMap { feed.place(id: $0)?.parent })
        }
        wantFirst(feed)
        let withdrawals = catalogueWithdrawals
        let ran: (report: SyncReport, error: Error?, feed: HushOSClient.Feed)?
        do { ran = try await runFeed(workspaceId, mark: mark, building: true) } catch {
            if Self.ends(error) { withdrawCatalogue(because: error, of: workspaceId) } else { catalogueState = .failed(ErrorWords.say(error) ?? ErrorWords.generic) }
            return false
        }
        // Withdrawn while it opened (the server's answer for the workspace refused it): never ready after that.
        guard catalogueWithdrawals == withdrawals else { return false }
        guard let (report, error, ranOn) = ran, ranOn === feed else {
            catalogueState = .failed(ErrorWords.generic)
            return false
        }
        if report.built { feedHasTree = true }
        // No tree (the disk refused it), a session that ended, or nothing on this phone and the server out of reach: nothing to show.
        let stopped = report.failure == .signedOut || report.failure == .refused || report.failure == .outdated
        let cursor = mirror.state(workspaceId)?.cursor ?? 0
        // A 401 elsewhere meanwhile (another request, an extension): nothing of this device's copy is shown under it.
        if let ended = sessionEnded() {
            withdrawCatalogue(because: ended)
            return false
        }
        if !feedHasTree || (report.failure != nil && !report.reachedHead && (stopped || cursor == 0)) {
            let failed = Self.error(of: report.failure, thrown: error)
            if stopped {
                withdrawCatalogue(because: failed, of: workspaceId)
            } else {
                catalogueState = .failed(ErrorWords.say(failed) ?? ErrorWords.generic)
            }
            return false
        }
        catalogueBlocked = nil
        catalogueWhole = !report.partial
        catalogueOwed.formUnion(settle(report, in: workspaceId))
        if report.built, !report.partial { letGoOfRowsGone(from: feed, in: workspaceId, by: cursor) }
        catalogueCaughtUp = report.reachedHead
        // Ready again after a withdrawal (a 401 the session route then lifted): the screens dropped everything, so everything
        // is owed to the next sync's answer, though the feed may have nothing new.
        if catalogueRedrawOwed {
            catalogueRedrawOwed = false
            catalogueOwed.formUnion(feed.all(standing: .live))
        }
        catalogueState = .ready
        endBuilding()
        // Read from this device alone, with nothing asked yet: then the server, as a sync. The screens draw meanwhile.
        guard report.failure == nil, !report.reachedHead else { return report.reachedHead }
        return await pullAfterOpening(workspaceId)
    }

    /*
     * The build's pull, once this device's copy is open: what changed since, settled and owed to the next sync's answer, as
     * `sync` does. A failure is kept for the syncs that waited for it (`catalogueBuildError`).
     */
    private func pullAfterOpening(_ workspaceId: String) async -> Bool {
        let mark = catalogueMarks.makeSignpostID()
        let withdrawals = catalogueWithdrawals
        let ran: (report: SyncReport, error: Error?, feed: HushOSClient.Feed)?
        do { ran = try await runFeed(workspaceId, mark: mark) } catch {
            // A session that ended between two batches (a 401 anywhere, a sign-out here): this device's copy stops answering.
            if Self.ends(error) { withdrawCatalogue(because: error, of: workspaceId) } else { catalogueBuildError = error }
            return false
        }
        guard let (report, error, feed) = ran else {
            catalogueBuildError = DriveAPIError.transport("HushOS is catching up with a change. Try again.")
            return false
        }
        catalogueOwed.formUnion(settle(report, in: workspaceId))
        if feedClient === feed { catalogueWhole = !report.partial }
        if report.failure != nil, !report.reachedHead {
            let failed = Self.error(of: report.failure, thrown: error)
            // As a build that asked first would have: a session that ended, an account the server won't serve, or a server too
            // old for this app. This device's copy stops answering, and a server too old is said, once.
            if report.failure == .signedOut || report.failure == .refused || report.failure == .outdated {
                withdrawCatalogue(because: failed, of: workspaceId)
            } else {
                catalogueBuildError = failed
            }
            return false
        }
        // Withdrawn meanwhile (the workspace's read refused): not caught up with anything.
        guard catalogueWithdrawals == withdrawals else { return false }
        catalogueCaughtUp = true
        photoNews.wake?()
        return true
    }

    /*
     * Pulls what changed since the tree stands and files it; returns the ids that changed, or nil when the server was not
     * asked because the catalogue was still being built or had to open from the phone alone. A build under way answers for
     * it: its pull follows the opening of this device's copy.
     */
    @discardableResult
    public func sync() async throws -> Set<String>? {
        try standing()
        // Superseded here: given up, as cancelled, before anything is asked or built, what was drawn withdrawn first
        // (`refuseEndedSession`).
        if !copySession.stands { try refuseEndedSession() }
        guard mirror != nil else {
            // Nobody else pays then: a sync that wasn't answered is followed by nothing.
            await payOwedPhotos()
            return nil
        }
        // Only this device's workspace copy has answered so far: asked again, in the background (a reconnect brings this here).
        _ = confirmWorkspace()
        if let running = catalogueBuilding ?? (catalogueState == .ready ? nil : startBuild()) {
            let pulled = await running.value
            if let catalogueBuildError { throw catalogueBuildError }
            // Given up while it waited (a screen gone): what the pull changed stays owed to a sync whose answer is shown.
            try Task.checkCancellation()
            return pulled ? takeOwed() : nil
        }
        let workspaceId = try await loadWorkspace().workspaceId
        let mark = catalogueMarks.makeSignpostID()
        let ran: (report: SyncReport, error: Error?, feed: HushOSClient.Feed)?
        do { ran = try await runFeed(workspaceId, mark: mark) } catch {
            if Self.ends(error) { withdrawCatalogue(because: error, of: workspaceId) }
            throw error
        }
        guard let (report, error, feed) = ran else {
            throw DriveAPIError.transport("HushOS is catching up with a change. Try again.")
        }
        let touched = takeOwed().union(settle(report, in: workspaceId))
        if feedClient === feed { catalogueWhole = !report.partial }
        if report.failure != nil, !report.reachedHead {
            // Told with the next sync: this one says it didn't reach the server.
            catalogueOwed.formUnion(touched)
            let failed = Self.error(of: report.failure, thrown: error)
            if report.failure == .signedOut || report.failure == .refused || report.failure == .outdated { withdrawCatalogue(because: failed, of: workspaceId) }
            throw failed
        }
        if feedClient === feed { catalogueCaughtUp = true }
        // The feed says nothing of the backup record, which the photos' keeper asks for again in its own time.
        photoNews.wake?()
        // Given up meanwhile: its answer is dropped, so what changed stays owed to the next.
        if Task.isCancelled {
            catalogueOwed.formUnion(touched)
            throw CancellationError()
        }
        return touched
    }

    /* What builds over a built catalogue found different and no sync has returned yet; returned once. */
    private func takeOwed() -> Set<String> {
        defer { catalogueOwed = [] }
        return catalogueOwed
    }

    /*
     * This folder's children from the crate's tree, or nil when the catalogue cannot answer for it: not built, partial (a
     * kept folder's walk would take what is missing for gone), not a folder here, or gone.
     */
    public func catalogueChildren(of folderId: String) -> [Opened]? {
        // An id a family row shared with the own drive's: the catalogue never answers for it (a family root would list the own folder).
        guard catalogueStands(), let feed = listingFeed, !opened.isAmbiguous(folderId), own(folderId) != nil,
              let ids = feed.children(folder: folderId), let ws = shownWorkspace?.workspaceId else { return nil }
        var items: [Opened] = []
        for id in ids {
            if let item = own(id) {
                // A listing learned a move or a trash the feed hasn't brought yet: the server lists this folder until it does.
                guard item.node.parentId == folderId, item.node.trashedAt == nil else { return nil }
                items.append(item)
            } else if catalogueClosed[NodeRef(workspaceId: ws, nodeId: id)] == nil {
                // Neither opened nor known not to open (its body wasn't read at the change the crate named): a walk of this
                // folder would take it for gone, so the server lists it.
                return nil
            }
        }
        return items.sorted(by: Opened.byName)
    }

    /*
     * A folder of the own drive from this device's copy, with nothing asked of the server: as soon as the folders above it
     * and what it holds are open, ahead of the rest (`want`). Nil when the catalogue can't list it (not this drive's, a
     * partial tree, or the build stopped first): the caller lists it the usual way.
     */
    public func contentsFromDevice(of folderId: String, holding held: [NodeRef] = []) async -> FolderContents? {
        guard catalogueStands() else { return nil }
        want(folderId)
        if catalogueState == .idle { _ = startBuild() }
        let found: FolderContents?? = await whileOpening {
            if !catalogueStands() { return .some(nil) }
            if let items = catalogueChildren(of: folderId) { return .some(FolderContents(items: items, unreadable: catalogueUnreadable(of: folderId), held: standings(of: held))) }
            // Not a folder this drive's tree shows (a share's, or gone): nothing to wait for.
            if feedHasTree, let feed = feedClient, feed.place(id: folderId)?.standing.isShown != true { return .some(nil) }
            return nil
        }
        return found ?? nil
    }

    /*
     * Recent from this device's copy, with nothing asked of the server: once its rows are open, before the rest of the drive
     * is (`wantedRecents`). Nil when it can't say yet and the build stopped first.
     */
    public func recentsFromDevice(limit: Int = 60) async -> Recents? {
        guard catalogueStands() else { return nil }
        if catalogueState == .idle { _ = startBuild() }
        let found = await whileOpening { wantedRecents(limit: limit) }
        return catalogueStands() ? found : nil
    }

    /*
     * Recent from the rows the build opened first (`wantFirst`), while the rest still opens; the whole catalogue's once it
     * is ready. The rows picked are the newest by the server's time with every tie, so Recent's walk over the live ones is
     * the whole drive's, as long as it fills its rows before it runs out of them. Nil until they are open, and when they
     * don't fill Recent (many in one folder, or trashed): the whole catalogue answers then.
     */
    func wantedRecents(limit: Int) -> Recents? {
        guard catalogueStands() else { return nil }
        if catalogueState == .ready { return catalogueRecents(limit: limit) }
        guard catalogueState == .building, feedHasTree, let feed = feedClient, let picked = recentPicked,
              let ws = shownWorkspace?.workspaceId, feedClientWorkspace?.lowercased() == ws.lowercased() else { return nil }
        var found: [Opened] = []
        for id in picked.ids {
            guard feed.place(id: id)?.standing == .live else { continue }
            guard let item = own(id) else {
                if catalogueClosed[NodeRef(workspaceId: ws, nodeId: id)] != nil { continue }
                return nil
            }
            if item.node.parentId != nil, item.isFolder || item.node.currentVersion != nil { found.append(item) }
        }
        let parent: (String) -> String? = { self.own($0)?.node.parentId }
        guard picked.all || Opened.collapsedRecents(found, limit: limit, parentOf: parent).count >= limit else { return nil }
        return Recents(found + familyIndexed(), limit: limit) { self.own($0)?.node.parentId ?? self.familyParent(of: $0) }
    }

    /* What this folder holds that doesn't open here, as the feed last had it. */
    func catalogueUnreadable(of folderId: String) -> [UnreadableItem] {
        guard let feed = listingFeed, let ws = shownWorkspace?.workspaceId else { return [] }
        return (feed.children(folder: folderId) ?? []).filter { own($0) == nil }
            .compactMap { catalogueClosed[NodeRef(workspaceId: ws, nodeId: $0)] }.map { UnreadableItem($0, opensNowhere: opensNowhere($0)) }.sorted(by: UnreadableItem.inOrder)
    }

    /* One opened item by id, when this device knows it (the catalogue opens the whole drive). */
    public func openedItem(_ id: String) -> Opened? { opened.ref(for: id).flatMap(trustedRow) }

    /* Whether a row by this id is here, not in the trash, and doesn't open: it is somewhere, and this phone can't show it. */
    public func holdsClosed(_ id: String) -> Bool { catalogueClosed.contains { $0.key.nodeId == id.lowercased() && $0.value.trashedAt == nil } }

    /* Everything live in this workspace, for Recent, search and tags: the crate's answer, the top folder included. */
    public func catalogueAll() -> [Opened] {
        guard catalogueStands(), let feed = catalogueFeed else { return [] }
        return feed.all(standing: .live).compactMap { own($0) }
    }

    /*
     * What changed most recently below the top folder, folders included (as the web's Recent), from the catalogue (`Recents`),
     * with the family folders' indexes: one walk over all of them, so a family file changed after an own one comes first and
     * a folder stands in for what it holds by the same rules on either side.
     */
    public func catalogueRecents(limit: Int = 60) -> Recents? {
        guard catalogueStands(), catalogueState == .ready else { return nil }
        let found = (catalogueAll() + familyIndexed()).filter { $0.node.parentId != nil && ($0.isFolder || $0.node.currentVersion != nil) }
        return Recents(found, limit: limit) { own($0)?.node.parentId ?? self.familyParent(of: $0) }
    }

    /*
     * What is in the trash by itself, with whether its folder is too; newest first, as the server lists them. Whatever is
     * under a folder deleted for good is the crate's to leave out.
     */
    public func catalogueTrash() -> [(item: Opened, parentTrashed: Bool)]? {
        // Not from a partial tree, nor from this device's copy before a pull reached the end of the feed (`catalogueCaughtUp`):
        // Empty Trash asks about what it counted, and deletes everything the server holds.
        // Nor while a session's rows are still opening: one newly trashed may wait for its batch. Nor before what the server
        // emptied is out of it.
        guard catalogueStands(), catalogueWhole, catalogueCaughtUp, !catalogueOpening, emptyingsPulled == emptyings, let feed = catalogueFeed else { return nil }
        return feed.all(standing: .trashed).compactMap { own($0) }.sorted(by: Opened.byTrashed).map { item in
            (item, item.node.parentId.flatMap { feed.place(id: $0) }?.standing == .trashed)
        }
    }

    /*
     * Every item of this drive, those in the Trash and inside it too, and those whose folder isn't here though the feed was read
     * afresh for it; nil while the tree isn't whole, as for the Trash above.
     */
    func catalogueHeldIds() -> [String]? {
        guard catalogueStands(), catalogueWhole, catalogueCaughtUp, !catalogueOpening, let feed = catalogueFeed else { return nil }
        return [HushOSClient.Standing.live, .trashed, .inTrash, .waiting].flatMap { feed.all(standing: $0) }
    }

    /*
     * The Trash as this device's copy has it, for looking at while the server is asked: its rows open ahead of the rest when
     * the drive starts opening for it, and nothing of it is restored, deleted or counted before `trashList` answered. Nil
     * without a whole copy, and for a drive the server refused.
     */
    public func trashFromDevice() async -> TrashList? {
        guard catalogueStands() else { return nil }
        trashWanted = true
        if catalogueState == .idle { _ = startBuild() }
        // Looked through the tree for once, then only at the rows still to be tried: they come a batch at a time, the rest of a
        // large drive's after them.
        var untried: [String] = []
        let found = await whileOpening {
            untried.removeAll(where: tried)
            return untried.isEmpty ? heldTrash(&untried) : nil
        }
        return catalogueStands() ? found : nil
    }

    /* Whether this row of the own drive was tried: it is open, or doesn't open here. */
    private func tried(_ id: String) -> Bool {
        own(id) != nil || shownWorkspace.map { catalogueClosed[NodeRef(workspaceId: $0.workspaceId, nodeId: id)] != nil } == true
    }

    /*
     * The device's copy of the Trash once every row of it was tried, or nil with those `untried`; one that doesn't open is
     * `trashList`'s to say.
     */
    func heldTrash(_ untried: inout [String]) -> TrashList? {
        guard let feed = listingFeed else { return nil }
        let ids = feed.all(standing: .trashed)
        untried = ids.filter { !tried($0) }
        guard untried.isEmpty else { return nil }
        let rows = ids.compactMap(own)
        return TrashList(rows: rows.sorted(by: Opened.byTrashed).map { row in
            trashRow(row, parentTrashed: row.node.parentId.flatMap { feed.place(id: $0) }?.standing == .trashed)
        })
    }

    /* What is in this account's Trash and doesn't open here: said to be missing, never left out in silence. */
    func catalogueUnreadTrash() -> [UnreadTrash] {
        guard catalogueWhole, catalogueCaughtUp, !catalogueOpening, let feed = catalogueFeed, let ws = shownWorkspace?.workspaceId else { return [] }
        return feed.all(standing: .trashed).filter { own($0) == nil && catalogueClosed[NodeRef(workspaceId: ws, nodeId: $0)] != nil }
            .map { UnreadTrash(id: $0, above: []) }
    }

    /* Where an own row stands, from the crate's tree; nil when the catalogue can't say. */
    func catalogueStanding(of ref: NodeRef) -> RowStanding? {
        guard let feed = catalogueFeed, ref.workspaceId == feedClientWorkspace?.lowercased() else { return nil }
        // Trashed or deleted from here: Info closes on it, whatever the tree says of where it is.
        if removedRows.contains(ref) { return .removed }
        guard let place = feed.place(id: ref.nodeId) else { return .absent }
        switch place.standing {
        case .live: return opened[ref].map { .live($0) } ?? .absent
        case .trashed, .inTrash: return .held
        case .gone: return .removed
        case .waiting: return .absent
        }
    }

    /*
     * A file's thumbnail: opened from the sealed trailer kept on the phone, or from the server's, which is then kept. One kept
     * that doesn't open (its bytes damaged) is fetched again.
     */
    func thumbnail(of item: Opened, opened version: OpenedVersion, turns: Turns? = nil) async throws -> Data? {
        guard let current = item.node.currentVersion else { return nil }
        let store = mirror?.thumbnails
        if let kept = store?.sealed(current.id) {
            if let picture = try? thumbnailDecrypt(content: version.content, fetched: kept) { return picture }
            store?.forget(current.id)
        }
        // Before anything is asked: what a sign-out, a let-go of its family or a refusal of the drive overtakes is neither kept nor shown.
        let (gate, asked, refusals) = (copyGate(familyWorkspace: item.node.workspaceId), store?.letGoes, driveRefusals)
        let gone = mirror?.thumbnailsGone(of: item.node.workspaceId)
        guard let address = try await thumbnailAddresses.address(of: current.id, in: item.node.workspaceId), let url = URL(string: address) else { return nil }
        // The range is a fixed tail window (so the store never learns the trailer's length); keep only the trailer at its end.
        let (api, content) = (api, version.content)
        let fetch = { @Sendable () async throws -> (Data, Data) in
            let window = try await api.range(url, try thumbnailRange(suite: content.suite, plaintextSize: content.plaintextSize, thumbnailBytes: content.thumbnailBytes))
            let trailer = Data(window.suffix(Int(content.thumbnailBytes) + 16))
            return (trailer, try thumbnailDecrypt(content: content, fetched: trailer))
        }
        let (trailer, picture) = if let turns { try await turns.run(fetch) } else { try await fetch() }
        try refuseRefused(since: refusals)
        try store?.keep(current.id, of: item.node.workspaceId, trailer, gate: gate, asked: asked)
        // With no store to keep it in too, and when it was another process that heard so.
        try gate.check()
        if let gone, let now = mirror?.thumbnailsGone(of: item.node.workspaceId), now != gone { throw CancellationError() }
        return picture
    }
}
