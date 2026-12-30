import Foundation
import HushOSCore

/*
 * A file opened in the Files app comes from the copy this phone keeps ("Keep on this phone") where that is its current
 * version. Only the object's bytes do. Everything that decides whether it may be opened is asked of the server as for a
 * download, its address included, and an answer decides, whatever is kept. Android's documents provider has the same.
 *
 * Nobody answered (`Offline.unanswered`): what the app itself opens offline is opened here, by the rule of `keptHere`. A phone
 * whose network swallows everything gets ten seconds for the whole asking, and only where the copy passes that rule already;
 * otherwise the request's own thirty stay.
 *
 * What HushOS refused of all files of the drive meanwhile, or before and not taken back since, closes the copy (`StandingNoes`).
 * Any doubt about it is as if there were none: the file comes from the server, or can't be reached. Before it is handed
 * over, all of it is asked once more.
 */
extension Offline {
    /*
     * Whether nobody said anything of what was asked for: no connection, no answer in time, something in between that answered
     * instead of HushOS, a server too busy or failing. All else is an answer and decides: 401, 403, 404, 410, 426, a pause, the
     * trash, a key change on its way. So does a refusal by a code this version doesn't know (`certain` is for what a no would
     * delete, and takes one for nobody's). A request that was cancelled is neither.
     */
    static func unanswered(_ error: Error) -> Bool {
        if ErrorWords.isCancellation(error) { return false }
        if isUnreachable(error) || error as? FamilyFilesError == .unanswered { return true }
        let status: Int
        switch error {
        // A page in HushOS's place, without its words: a Wi-Fi sign-in, a proxy. A family's routes say that themselves (`GroupsAPI.get`).
        case DriveAPIError.notFound(DriveAPIError.noReply), DriveAPIError.server(_, DriveAPIError.noReply): return true
        case DriveAPIError.server(let said, _): status = said
        case let error as GroupsAPIError: status = error.status
        case let error as URLError: return error.code != .cancelled
        default: return false
        }
        // 501 is this server's own word for what it doesn't have, and `own` was never asked of one.
        return status == 0 || [408, 429].contains(status) || status >= 500 && ![501, DriveAPIError.own].contains(status)
    }

    /* How long the server is waited for where the kept copy could be opened without it. */
    public static let patience: Duration = .seconds(10)
}

/*
 * What `ask` answers, or that nobody did once `limit` is over: it is cancelled then, and what it still says is for nobody.
 * Without a limit, and once the server said no to something `ask` asked (`DriveAPI.noes`), it takes as long as it takes: a no
 * may still be made sense of by then, or be on its way out of `ask`.
 */
func answered<T: Sendable>(within limit: Duration?, _ ask: @escaping @Sendable () async throws -> T) async throws -> T {
    guard let limit else { return try await ask() }
    let (answers, first) = AsyncThrowingStream.makeStream(of: T.self)
    let noes = Vault.Counter()
    let asking = Task {
        do {
            first.yield(try await DriveAPI.$noes.withValue(noes) { try await ask() })
            first.finish()
        } catch { first.finish(throwing: error) }
    }
    let clock = Task {
        try await Task.sleep(for: limit)
        guard noes.now == 0 else { return }
        first.finish(throwing: DriveAPIError.transport(DriveAPIError.noReply))
    }
    defer {
        asking.cancel()
        clock.cancel()
    }
    for try await answer in answers { return answer }
    throw CancellationError()
}

extension Vault {
    /* A file for the Files app. */
    public struct FilesCopy: Sendable {
        public let file: URL
        public let item: Opened
        public let rootId: String
    }

    /*
     * A file of this account's own drive for the Files app, readable, at `<downloads>/<item>/<version>/content`, where a try that
     * was cut off is gone on from. `allowed` throws where Files may open nothing (App lock): the last thing asked.
     */
    public func contentsForFiles(_ id: String, in downloads: URL = Unbacked.downloads, patience: Duration = Offline.patience,
                                 allowed: @escaping @Sendable () throws -> Void, progress: @escaping @Sendable (Double) -> Void = { _ in }) async throws -> FilesCopy {
        let gate = copyGate(familyWorkspace: nil)
        let here = keptHere(id, gate) != nil
        let asked: FileAsked?, item: Opened, rootId: String, kept: KeptObject?
        do {
            let found = try await answered(within: here ? patience : nil) { try await self.ask(id, apart: here) }
            (asked, item, rootId) = (found.asked, found.asked.item, found.rootId)
            kept = keptObject(item, found.asked.opened.content.plaintextSize, family: nil, gate)
        } catch where Offline.unanswered(error) {
            if let no = api.standingNo(for: Set([.own] + (workspaceFromDevice().map { [.of(id: $0.workspaceId)] } ?? []))) { throw no }
            guard let copy = keptHere(id, gate) else { throw error }
            (asked, item, rootId, kept) = (nil, copy.item, copy.rootId, copy.object)
        }
        let file = downloads.appendingPathComponent("\(item.id)/\(item.node.currentVersion?.id ?? "none")", isDirectory: true).appendingPathComponent("content")
        do {
            try gate.perform {
                #if os(macOS)
                // Marked out of backups as it is made: a Mac keeps it in the shared folder, which a backup takes.
                Unbacked.folder(downloads)
                #endif
                try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            }
            try await write(asked, or: kept, to: file, gate: gate, progress: progress)
        } catch {
            if asked == nil { Self.drop(file) }
            throw error
        }
        #if DEBUG
        if let beforeHandOver { await beforeHandOver() }
        #endif
        // Nothing is waited for from here on.
        var last = item
        do {
            try standing()
            try gate.check()
            // Signed out or another account in, by the app: this process hears of it here first.
            guard Auth.currentSession == session else { throw SessionOver() }
            if asked == nil {
                if let no = api.standingNo(for: [.own, .of(id: item.node.workspaceId)]) { throw no }
                guard let now = keptHere(id, gate), now.object.place == kept?.place else { throw Self.unreached }
                // Renamed or moved by the app meanwhile: as it is now.
                last = now.item
            }
            try allowed()
        } catch {
            Self.drop(file)
            throw error
        }
        // The row as Files was last given it, where it is still of these bytes.
        if asked != nil, let held = opened[item.ref], held.node.currentVersion?.id == item.node.currentVersion?.id { last = held }
        return FilesCopy(file: file, item: last, rootId: rootId)
    }

    static let unreached = DriveAPIError.transport(DriveAPIError.noReply)
    /* HushOS answered, and it can't be told what the file is by now: Files asks again, and no copy kept here is opened for it. */
    private static let unclear = DriveAPIError.server(DriveAPIError.own, "HushOS is catching up with a change. Try again.")

    /* `apart`: what other callers may be waiting for too (the drive, a listing) isn't cancelled with this file, only the address. */
    private func ask(_ id: String, apart: Bool) async throws -> (asked: FileAsked, rootId: String) {
        func look() async throws -> (Opened, String) {
            let (rootId, drive) = (try await self.rootId(), try await workspaceId())
            // An extension may know an item only by what the app synced: its folder is asked then, as for any other.
            if opened[id] == nil, lastSeen(id) == nil, let parent = mirror?.chain(drive, id)?.first?.parentId { rememberParent(id, parent: parent) }
            return (try await resolve(id), rootId)
        }
        let (item, rootId) = apart ? try await Task { try await look() }.value : try await look()
        return (try await address(of: item), rootId)
    }

    /*
     * The server's word on the file's current version, which its address is. It gives that of an earlier one too, and of a file in the
     * trash, with the file as it is now: replaced or moved since it was opened here, it is looked up where it is. Once: one that moves
     * again is opened, and one replaced again is asked for later. So is one whose folder is gone by then, which says nothing of the
     * file (as `FamilyFilesSource.lookUp`), and one that can't be read in the answer.
     */
    func address(of item: Opened, again: Bool = true) async throws -> FileAsked {
        try Task.checkCancellation()
        let opened = try openVersion(item)
        let family = isFamilyWorkspace(item.node.workspaceId)
        let url = try await api.versionURL(opened.versionId, workspaceId: item.node.workspaceId)
        if url.saysFile {
            guard let now = url.node, now.ref == item.ref else { throw Self.unclear }
            guard now.trashedAt == nil else { throw DriveAPIError.trashed("This item is in the trash.") }
            let replaced = now.currentVersion?.id.lowercased() != opened.versionId.lowercased()
            if replaced || again && now.parentId?.lowercased() != item.node.parentId?.lowercased() {
                guard again, let parent = now.parentId else { throw Self.unclear }
                let list: OpenedListing
                do { list = try await openListing(of: parent, in: item.node.workspaceId, for: item.id) } catch DriveAPIError.notFound(DriveAPIError.noReply) {
                    throw Self.unreached
                } catch DriveAPIError.notFound, DriveAPIError.trashed { throw Self.unclear }
                if let closed = list.closed[item.ref] { throw closed.error }
                guard let found = self.opened[item.ref] else { throw Self.unclear }
                return try await address(of: found, again: false)
            }
        }
        return FileAsked(item: item, opened: opened, address: url.url, family: family)
    }

    /*
     * The file's bytes to `file`: from the kept copy as far as that is good, and the rest from the server. Without the server's
     * word (`asked` nil) it is the copy or nothing.
     */
    func write(_ asked: FileAsked?, or kept: KeptObject?, to file: URL, gate: FamilyCopyGate, progress: @escaping @Sendable (Double) -> Void) async throws {
        if let kept, try await copy(kept, to: file, gate: gate, progress: progress) { return }
        guard let asked else { throw Self.unreached }
        try await fetch(asked, to: { _ in file }, gate: gate, progress: progress)
    }

    /*
     * False where the kept copy ended or was damaged on the way. Most of a chunk may be written by the time its second reading turns
     * out to be another, never the whole: the server's part begins by cutting the file back to its whole chunks (`Resumable`).
     */
    private func copy(_ kept: KeptObject, to file: URL, gate: FamilyCopyGate, progress: @escaping @Sendable (Double) -> Void) async throws -> Bool {
        let content = kept.content
        let layout = try contentLayout(suite: content.suite, plaintextSize: content.plaintextSize, thumbnailBytes: content.thumbnailBytes)
        do {
            try await Resumable.download(to: file, count: layout.chunkCount, chunkBytes: layout.chunkBytes, size: content.plaintextSize, progress: progress, gate: gate) { index in
                #if DEBUG
                if let beforeChunk { await beforeChunk(index) }
                #endif
                return try await kept.chunk(index)
            }
            return true
        } catch is KeptObject.Lost { return false }
    }

    private static func partial(_ file: URL) -> URL { file.appendingPathExtension("part") }

    /* Nothing readable stays of a file that isn't handed over. */
    static func drop(_ file: URL) {
        for gone in [file, partial(file)] { try? FileManager.default.removeItem(at: gone) }
    }

    /* The copy kept of an item's current version, as the server's own row of it has it. */
    func keptObject(_ item: Opened, _ size: UInt64?, family groupId: String?, _ gate: FamilyCopyGate) -> KeptObject? {
        guard KeptStore.isBegun(), let place = KeptPlace(item, family: groupId), let accountKey = try? unlockAccount(),
              let kept = KeptObject.open(place, accountKey: accountKey, session: session, gate: gate), kept.isOf(item.node.currentVersion, size: size) else { return nil }
        return kept
    }

    /*
     * What may be opened of the own drive in Files without the server, which is what the app opens without it: the version kept
     * is the one the item had as this phone last had the drive, and neither the item nor a folder above it was in the trash
     * then. The same account is signed in, by the stored session and by what the server last said of it (`KeptObject.open`: its
     * gate). The rows open one under the other from the drive's key as kept here, so they lead to its top, and are filed nowhere. Asked of the disk each time: the app writes it, in another process.
     */
    private func keptHere(_ id: String, _ gate: FamilyCopyGate) -> (item: Opened, rootId: String, object: KeptObject)? {
        guard KeptStore.isBegun(), let drive = workspaceFromDevice(), let rows = lastHad(drive.workspaceId, id),
              var key = topParentKey, let row = rows.first, let top = rows.last else { return nil }
        do {
            for node in rows.reversed() {
                try node.checkEnvelopeSuite()
                key = try nodeOpen(ctx: NodeKeyContext(workspaceId: node.workspaceId, nodeId: node.id, parentId: node.parentId ?? node.workspaceId,
                                                       parentKeyEpoch: node.parentKeyEpoch, keyEpoch: node.keyEpoch),
                                   parentKey: key, keyEnvelope: try base64urlDecode(value: node.keyEnvelope))
            }
            let metadata = try metadataOpen(ctx: MetadataContext(workspaceId: row.workspaceId, nodeId: row.id, metadataVersion: row.metadataVersion),
                                            nodeKey: key, envelope: try base64urlDecode(value: row.metadataEnvelope))
            let item = Opened(node: row, metadata: metadata, nodeKey: key)
            guard let object = keptObject(item, item.size, family: nil, gate) else { return nil }
            return (item, top.id, object)
        } catch { return nil }
    }

    /*
     * The same of a family's file, once its location's record and the session were asked (`FamilyFilesSource`): the rows are
     * those an accepted check of the family read. An extension that has just started has none of the family's keys, so the name,
     * type and date are the card's, and only where the card is of the very record the row has (`renewCards`). Filed nowhere, and
     * without a key.
     */
    func keptHere(_ ref: NodeRef, family groupId: String, _ gate: FamilyCopyGate) -> (item: Opened, object: KeptObject)? {
        // A let-go the mirror couldn't take yet (`letGoRows`): its rows still look confirmed.
        guard KeptStore.isBegun(), !rowsOwed.contains(ref.workspaceId), !refusalsOwed.contains(ref.workspaceId),
              let row = lastHad(ref.workspaceId, ref.nodeId, confirmed: true)?.first, let accountKey = try? unlockAccount(),
              let version = row.currentVersion, let place = KeptPlace(workspace: ref.workspaceId, node: ref.nodeId, version: version.id, family: groupId),
              let object = KeptObject.open(place, accountKey: accountKey, session: session, gate: gate), object.isOf(version, size: object.content.plaintextSize),
              object.card.metadataVersion == row.metadataVersion else { return nil }
        let size = object.content.plaintextSize
        let metadata = NodeMetadata(name: object.card.name, mime: object.card.mime, size: size, modified: object.card.modified, attributes: [:])
        return (Opened(node: row, metadata: metadata, contentSize: size, picture: object.content.thumbnailBytes > 0), object)
    }

    /* An item and the folders above it as this phone last had them (`Mirror.chain`), where nothing this process heard since says otherwise. */
    private func lastHad(_ workspaceId: String, _ id: String, confirmed: Bool = false) -> [NodeView]? {
        guard noted(in: workspaceId.lowercased()), let rows = mirror?.chain(workspaceId, id, confirmed: confirmed), !rows.contains(where: { row in
            removedRows.contains(row.ref) || opened[row.ref].map { row.isOlder(than: $0.node) } == true
        }) else { return nil }
        return rows
    }

    /*
     * Everything the server says of items is noted in the mirror where it is newer than the rows there, before anybody is answered
     * with it (`DriveAPI.ear`): this extension may be started afresh without a network next, and would hand Files an earlier version
     * as the current one, which Files would then go on showing. What can't be noted isn't answered: it is as if the server hadn't
     * been reached, and Files asks again. On a phone that keeps nothing it is answered all the same.
     */
    nonisolated func hear() {
        api.ear.set { [weak self] said in try await self?.note(said) }
    }

    private func note(_ said: ItemsSaid) throws {
        for (workspace, of) in said.workspaces { notesOwed[workspace, default: ItemsSaid.Of()].merge(of) }
        // Each of them tried, whatever becomes of another.
        let unnoted = said.workspaces.keys.filter { !noted(in: $0) }
        guard unnoted.isEmpty || !KeptStore.isBegun() else { throw Self.unreached }
    }

    /*
     * The same of what photo backup hears of files it sent: the app may be told so before its feed is. Returns those of which it couldn't
     * be written. It is tried again at each later answer, for not every one of them is asked about again.
     */
    func note(_ said: [PhotoCopy: CopySaid], in workspaceId: String) -> Set<PhotoCopy> {
        guard KeptStore.isBegun() else { return [] }
        let gone = said.filter { ["gone", "trashed", "replaced"].contains($0.value.state) }
        if gone.isEmpty {
            _ = noted(in: workspaceId.lowercased())
            return []
        }
        do { try note(ItemsSaid(gone: gone.map { $1.state == "replaced" ? $0.versionId : $0.id }, in: workspaceId)) } catch { return Set(gone.keys) }
        return []
    }

    /* Whether what was said of a drive's items is in the mirror by now. */
    private func noted(in workspace: String) -> Bool {
        guard let owed = notesOwed[workspace] else { return true }
        let own = shownWorkspace?.workspaceId
        guard let mirror = diskMirror(), (try? mirror.noteShown(own?.lowercased() == workspace ? own ?? workspace : workspace, owed, gate: copyGate(familyWorkspace: nil))) == true else { return false }
        notesOwed[workspace] = nil
        return true
    }

    // MARK: Cards

    /* A kept file of a family whose card may say an earlier name than its row (`KeptLook.cards`). */
    struct KeptCard: Sendable {
        let place: KeptPlace
        let item: Opened
    }

    /*
     * Cards brought up to date with their items' names: the Files extension names a family's kept file by its card while the
     * server can't be asked. The app's sync finds them (`followKept`), those from before the card said which record it is of
     * included, once each. One card at a time under the locks, and what fails is tried at the next look.
     */
    func renewCards(_ cards: [KeptCard]) async {
        guard !cards.isEmpty, let key = try? await keepable() else { return }
        for card in cards {
            let (item, version) = (card.item, card.item.node.metadataVersion)
            let gate = copyGate(familyWorkspace: card.place.groupId == nil ? nil : card.place.workspaceId)
            let userId = session.userId
            do {
                try await KeptLists.apart {
                    let store = KeptStore(userId: userId, within: { try gate.perform($0); return true })
                    try store.renew(card.place, key) { now in
                        // Of a restored version the record's date is of another: the card doesn't say that it is the row's.
                        let of = item.metadataIsStale ? nil : version
                        guard now.metadataVersion != of, now.metadataVersion ?? 0 <= version else { return false }
                        (now.name, now.mime, now.modified, now.metadataVersion) = (item.name, item.metadata.mime, item.metadata.modified, of)
                        return true
                    }
                }
                cardsRenewed[card.place] = version
            } catch { continue }
        }
    }
}
