import Foundation
import HushOSClient
import HushOSCore

/* Another item in the folder has the name: the system is told which, and settles it (an item it is about to delete, or a new name). */
public struct DiskCollision: Error {
    public let existing: Opened
}

/* A folder the system expected to find empty isn't. */
public struct DiskFolderNotEmpty: Error {}

/*
 * The folder on disk, carried to HushOS (DiskSaves.swift says how a save ends). Every call may come again for the same wish, so
 * each is the same when it was already done.
 */
extension Vault: DiskDrive {
    /* No answer about an item: the system asks again by itself. */
    static let askAgain = DriveAPIError.server(503, "HushOS is catching up with a change. Try again.")

    /*
     * `ask`, whose word that an item is gone takes it off the disk, ends a kept copy, or lets a deletion count as done. The
     * server says that of every item in a drive it refuses as well, where they all still are. So it counts only when what the
     * item is in is `served` then, it is said a second time, and what it is in is served still: in this vault's session, with
     * no refusal `heard` meanwhile, here or in another process (nil: that can't be told).
     */
    func surely<T>(heard: () -> [UInt64]?, served: () async throws -> Void, _ ask: () async throws -> T) async throws -> T {
        let before = heard()
        do { return try await ask() } catch where DiskSaver<Vault>.gone(error) {}
        try refuseEndedSession()
        try await served()
        do { return try await ask() } catch where DiskSaver<Vault>.gone(error) {
            try refuseEndedSession()
            try await served()
            try refuseEndedSession()
            throw before != nil && before == heard() ? error : Self.askAgain
        }
    }

    /* The same, of an item in this account's drive, or in a share's while that drive is served. */
    func surely<T>(served: () async throws -> Void, _ ask: () async throws -> T) async throws -> T {
        try await surely(heard: refusalsHeard, served: served, ask)
    }

    func surely<T>(in workspaceId: String, _ ask: () async throws -> T) async throws -> T {
        try await surely(served: { try await driveServed(workspaceId) }, ask)
    }

    /* The same, of an item in a family folder, whose refusals are counted by themselves. */
    func surely<T>(inFamily workspaceId: String, at cursor: Int = 0, _ ask: () async throws -> T) async throws -> T {
        let folder = workspaceId.lowercased()
        return try await surely(heard: { refusalsKept([folder]) ? areaMirror()?.letGoes(of: folder).map { [UInt64($0)] } : nil },
                                served: { try await familyServed(workspaceId, at: cursor) }, ask)
    }

    /* Throws unless the server serves the drive, workspace and feed, asked now. Another drive by now says nothing of what is in this one. */
    func driveServed(_ workspaceId: String) async throws {
        let now = try await askWorkspace().view
        guard now.workspaceId.lowercased() == workspaceId.lowercased() else { throw Self.askAgain }
        _ = try await ownChanges(now.workspaceId, since: now.changeSeq ?? 0, limit: 1)
    }

    /* The same of a family folder. Only the server's own no says that it is refused; either way nothing is known of what is in it. */
    private func familyServed(_ workspaceId: String, at cursor: Int) async throws {
        do { _ = try await api.changes(workspaceId: workspaceId, since: cursor, limit: 1, certain: true) } catch DriveAPIError.notFound, DriveAPIError.trashed {
            throw DriveAPIError.transport(DriveAPIError.noReply)
        }
    }

    /* How often the drive was refused, as heard by this vault and by every process; nil when the shared count can't be read. */
    private func refusalsHeard() -> [UInt64]? {
        guard let mirror else { return [driveRefusals] }
        return mirror.driveRefusals.map { [driveRefusals, UInt64($0)] }
    }

    /* What the system hears of `error` in a request about the item `id` (nil: the top folder, or an item this request asks nothing more about): that it is gone only when `now` finds it nowhere. */
    public func verdict(of error: Error, on id: String?) async -> Error {
        guard DiskSaver<Vault>.gone(error) else { return error }
        guard let id else { return Self.askAgain }
        do { return try await now(id) == nil ? error : Self.askAgain } catch { return error }
    }

    /* A row this process has never met, nor the folder it was in, is for `now` to find. */
    func held(_ id: String) async throws -> Opened? {
        if opened[id] == nil, lastSeen(id) == nil, try await rootId() != id { return nil }
        do { return try await resolve(id) } catch where DiskSaver<Vault>.gone(error) { return nil }
    }

    /*
     * The folder it was last seen in is listed. Missing there it may have moved, which a process that just started can't know:
     * the feed says where it is, from its row's change on, or from the start when there is no row or the server has dropped that
     * far back. Only the feed says it is gone.
     */
    func now(_ id: String) async throws -> Opened? {
        let row = opened[id]
        var folderGone = false
        if let folder = row?.node.parentId ?? lastSeen(id) {
            switch try await listed(id, in: folder) {
            case .found(let found): return found
            case .folderGone: folderGone = true
            case .absent: break
            }
        }
        var change = try await lastChange(of: id, since: row?.node.changeSeq ?? 0)
        if change == nil, row?.node.changeSeq != nil {
            // Nothing new of it, and its folder went: it went inside.
            if folderGone { return nil }
            change = try await lastChange(of: id, since: 0)
        }
        return try await follow(change, of: id)
    }

    func now(_ id: String, after position: Int) async throws -> Opened? {
        if opened[id] != nil || lastSeen(id) != nil { return try await now(id) }
        return try await follow(try await lastChange(of: id, since: position), of: id)
    }

    /* Where the feed says an item is. It may move on meanwhile, and the folder it was in be deleted: gone only when nothing newer is said of it. */
    private func follow(_ said: NodeChange?, of id: String) async throws -> Opened? {
        var change = said
        for _ in 0 ..< 4 {
            guard let last = change, let node = last.node, node.trashedAt == nil, let parent = node.parentId else { return nil }
            rememberParent(node.id, parent: parent)
            let at = try await listed(id, in: parent)
            if case .found(let found) = at { return found }
            guard let newer = try await lastChange(of: id, since: last.changeSeq) else {
                if case .folderGone = at { return nil }
                break
            }
            change = newer
        }
        throw DriveAPIError.transport("HushOS is catching up with a change. Try again.")
    }

    func position() async throws -> Int { try await loadWorkspace().changeSeq ?? 0 }

    private enum Listed { case found(Opened), absent, folderGone }

    private func listed(_ id: String, in folder: String) async throws -> Listed {
        do {
            let found = try await surely(in: workspaceId(of: folder)) { try await openListing(of: folder) }
            guard found.listing.children.contains(where: { $0.id == id }) else { return .absent }
            // There, and not to be opened here: said as that, never as gone.
            if let closed = found.closed.first(where: { $0.key.nodeId == id.lowercased() }) { throw closed.value.error }
            guard let row = opened[id] else { return .absent }
            return .found(row)
        } catch where DiskSaver<Vault>.gone(error) {
            return .folderGone
        }
    }

    /* The last the own drive's feed says of an item after `since`; nil when it says nothing. */
    private func lastChange(of id: String, since: Int) async throws -> NodeChange? {
        try await lastChange(of: id, in: try await loadWorkspace().workspaceId, since: since)
    }

    /* The folder a family's item is in, as its feed says, for a process that has never met it. Only where to look: the listing is checked as any is. */
    func placed(_ ref: NodeRef) async throws -> String? {
        let gate = copyGate(familyWorkspace: ref.workspaceId)
        guard let node = try await lastChange(of: ref.nodeId, in: ref.workspaceId, since: 0)?.node,
              node.ref == ref, node.trashedAt == nil, let parent = node.parentId else { return nil }
        // Let go of while the feed was asked: its ids are out of the index on disk, and stay out.
        if (try? gate.check()) != nil { rememberParent(ref.nodeId, parent: parent) }
        return parent
    }

    private func lastChange(of id: String, in workspaceId: String, since: Int) async throws -> NodeChange? {
        var cursor = since
        var last: NodeChange?
        let own = workspaceId.lowercased() == workspace?.workspaceId.lowercased()
        while true {
            let page = own ? try await ownChanges(workspaceId, since: cursor) : try await api.changes(workspaceId: workspaceId, since: cursor)
            // Read from the start, every page says so and means nothing (crates/hushos-client/AGENTS.md).
            if page.resync, since > 0 { return try await lastChange(of: id, in: workspaceId, since: 0) }
            if let found = page.changes.last(where: { ($0.node?.id ?? $0.nodeId)?.lowercased() == id.lowercased() }) { last = found }
            guard page.hasMore, page.nextCursor > cursor else { return last }
            cursor = page.nextCursor
        }
    }

    func list(_ folderId: String) async throws -> [Opened]? {
        do {
            // Where the feed stood before: what comes while it is listed is asked about again.
            let before: Int = if let read = diskListed.values.map(\.seq).max() { read } else { try await position() }
            let listing = try await surely(in: workspaceId(of: folderId)) { try await listChildren(of: folderId) }
            diskListed[folderId] = (before, Set(listing.children.map(\.id)))
            return listing.children.compactMap { opened[$0.ref] }
        } catch where DiskSaver<Vault>.gone(error) {
            diskListed[folderId] = nil
            return nil
        }
    }

    func top() async throws -> String { try await rootId() }

    /*
     * Another item of the name. A folder listed once is taken as it was, with what was put in it since, while the feed says
     * nothing else of it: copying a thousand files in asks what changed a thousand times, and doesn't list them as often. A name
     * found there is looked up again before it is said to be taken.
     */
    private func collision(_ name: String, in folderId: String, except id: String? = nil) async throws -> Opened? {
        // Two items of one name are HushOS's to have, and the Files app numbers them itself. A Mac's folder can't hold them.
        #if !os(macOS)
        return nil
        #else
        func taken(_ rows: [Opened]) -> Opened? { rows.first { $0.id != id && sameName(one: $0.name, other: name) } }
        if try await unchanged(folderId), let seen = diskListed[folderId],
           taken(seen.ids.compactMap { opened[$0] }.filter { $0.node.parentId == folderId && $0.node.trashedAt == nil }) == nil { return nil }
        guard let rows = try await list(folderId) else { throw DiskFolderGone(id: folderId) }
        return taken(rows)
        #endif
    }

    /* Whether a folder is still as it was listed, what this process did in it aside. */
    private func unchanged(_ folderId: String) async throws -> Bool {
        guard var cursor = diskListed[folderId]?.seq else { return false }
        let workspaceId = try await loadWorkspace().workspaceId
        while true {
            let page = try await ownChanges(workspaceId, since: cursor)
            guard !page.resync, let seen = diskListed[folderId] else { return false }
            for change in page.changes {
                guard let node = change.node, node.trashedAt == nil, node.parentId == folderId else { continue }
                guard seen.ids.contains(node.id), opened[node.id]?.node.metadataVersion == node.metadataVersion else { return false }
            }
            diskListed[folderId]?.seq = page.nextCursor
            guard page.hasMore, page.nextCursor > cursor else { return true }
            cursor = page.nextCursor
        }
    }

    /* What HushOS has of the name and kind, for something the system found on disk and lost track of. On every system. */
    private func known(_ name: String, folder: Bool, in folderId: String) async throws -> Opened? {
        guard let rows = try await list(folderId) else { throw DiskFolderGone(id: folderId) }
        return rows.first { $0.isFolder == folder && sameName(one: $0.name, other: name) }
    }

    /* Put there by this process: the next name is compared with it too. */
    private func put(_ id: String, in folderId: String) { diskListed[folderId]?.ids.insert(id) }

    func publish(_ contents: DiskContents, over file: Opened, expected: String, sent: @escaping @Sendable (String) -> Void) async throws -> DiskLanded {
        try await uploadFromDisk(contents, name: file.name, mime: file.metadata.mime ?? contents.mime, in: try await file.node.parentId.orTop(self), replacing: file,
                                 expected: .some(expected)) { ids in ids.versionId.map(sent) }
    }

    func add(_ contents: DiskContents, name: String, in parentId: String, sent: @escaping @Sendable (String, String) -> Void) async throws -> DiskLanded {
        let landed = try await uploadFromDisk(contents, name: name, mime: contents.mime, in: parentId, replacing: nil, expected: nil) { ids in
            if let version = ids.versionId { sent(ids.nodeId, version) }
        }
        put(landed.file.id, in: parentId)
        return landed
    }

    /* One whose bytes landed is a save that landed, whatever this process can make of its row now. */
    private func uploadFromDisk(_ contents: DiskContents, name: String, mime: String?, in parentId: String, replacing: Opened?, expected: String??,
                                sent: @escaping @Sendable (BegunIds) -> Void) async throws -> DiskLanded {
        let begun = BegunBox()
        // A completion asked again is answered with the file as it is by then, which may be someone's newer version.
        func landed(_ file: Opened) -> DiskLanded { (file, begun.ids?.versionId == nil || file.node.currentVersion?.id == begun.ids?.versionId) }
        do {
            return landed(try await upload(source: .file(contents.file), name: name, mime: mime, in: parentId, replacing: replacing, thumbnail: contents.thumbnail,
                                    signing: (.own, .own), attributes: [:], moveOf: nil, expected: expected,
                                    onBegun: { ids in begun.ids = ids; sent(ids) }, progress: contents.progress, settles: true))
        } catch let landed as UploadLanded {
            guard let item = landed.landed else { throw landed }
            return (item, begun.ids?.versionId == nil || item.node.currentVersion?.id == begun.ids?.versionId)
        } catch {
            // What a conflicted completion reserved goes now, not when it expires.
            if case DriveAPIError.conflicted = error, let ids = begun.ids { await api.abortUpload(uploadId: ids.uploadId, workspaceId: ids.workspaceId) }
            throw error
        }
    }

    /* What is written about the folder on disk is this session's account's, and nothing of it once another is signed in, or nobody. */
    private nonisolated var diskWrites: DiskWrites {
        let gate = copyGate(familyWorkspace: nil)
        let session = api.session
        return { body in
            // The app signs out in another process: its session goes first and these files after it, so a write that finds the
            // session gone after it is taken away again, and one that finds it gone before isn't made.
            guard SharedKeychain.sessionInUse == session, (try? gate.perform(body)) != nil else { return true }
            return SharedKeychain.session == session
        }
    }

    private nonisolated var diskJournal: DiskJournal { DiskJournal(writes: diskWrites) }
    public nonisolated var diskRefusals: DiskRefusals { DiskRefusals(writes: diskWrites) }

    private func saver(_ journal: DiskJournal) -> DiskSaver<Vault> {
        let today = Calendar(identifier: .gregorian).dateComponents([.year, .month, .day], from: Date())
        return DiskSaver(drive: self, journal: journal, device: DeviceModel.current,
                         day: String(format: "%04d-%02d-%02d", today.year ?? 0, today.month ?? 0, today.day ?? 0))
    }

    /* New contents for a file. `base`: the version the person had on disk, where it is called `name` in `parentId`. */
    public func saveFromDisk(_ id: String, _ contents: DiskContents, base: String?, name: String, in parentId: String) async throws -> DiskSave {
        try await saver(diskJournal).save(id, contents, base: base, name: name, in: parentId)
    }

    /*
     * A file put in the folder. `key` is the system's own name for it, the same each time it asks.
     * `mayExist`: found on disk after the system lost track, so it may be one HushOS has. The same bytes under the same name are it.
     */
    public func addFromDisk(_ key: String, _ contents: DiskContents, name: String, in parentId: String,
                            mayExist: Bool = false) async throws -> (file: Opened, current: Bool) {
        _ = try checkName(name: name)
        let journal = diskJournal
        if journal.made("new:\(key)") == nil {
            if mayExist, let there = try await known(name, folder: false, in: parentId), try await same(there, contents.file) { return (there, true) }
            if let there = try await collision(name, in: parentId) { throw DiskCollision(existing: there) }
        }
        let made = try await saver(journal).add(key, contents, name: name, in: parentId)
        return (made.file, made.mine)
    }

    /* A file of that name HushOS has, for one the system holds no bytes of. */
    public func knownOnDisk(_ name: String, in parentId: String) async throws -> Opened? { try await known(name, folder: false, in: parentId) }

    /* A folder made in the folder. One of that name that is there already is it, when the system lost track (`mayExist`). */
    public func addFolderFromDisk(_ key: String, name: String, in parentId: String, mayExist: Bool = false) async throws -> Opened {
        let journal = diskJournal
        // Its creation landed and the answer was lost: the folder is listed under the id it was sent with.
        if let made = journal.made("new:\(key)") {
            if let row = try await list(parentId)?.first(where: { $0.id == made.id }) { return row }
            if let row = try await now(made.id, after: made.after) { return row }
        }
        if mayExist, let there = try await known(name, folder: true, in: parentId) { return there }
        if let there = try await collision(name, in: parentId) { throw DiskCollision(existing: there) }
        let position = try await position()
        let note: @Sendable (String) -> Void = { journal.made("new:\(key)", id: $0, version: "", after: position) }
        let made: Opened
        do {
            made = try await createFolder(in: parentId, name: name, onMinted: note)
        } catch where DiskSaver<Vault>.raced(error) || DiskSaver<Vault>.refusedHere(error) {
            // The folder's key changed since it was read: read again, and once more under the new one.
            guard try await list(parentId) != nil else { throw DiskFolderGone(id: parentId) }
            made = try await createFolder(in: parentId, name: name, onMinted: note)
        }
        put(made.id, in: parentId)
        return made
    }

    private func same(_ item: Opened, _ file: URL) async throws -> Bool {
        let size = (try FileManager.default.attributesOfItem(atPath: file.path)[.size] as? NSNumber)?.uint64Value
        guard item.size == size else { return false }
        let folder = Unbacked.folder(Unbacked.downloads).appendingPathComponent("same-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let ours = folder.appendingPathComponent("content")
        try await download(item.id, to: ours, gate: copyGate(familyWorkspace: nil)) { _ in }
        return FileManager.default.contentsEqual(atPath: ours.path, andPath: file.path)
    }

    /*
     * A new place, a new name, or both; nil when the item is gone. What the server won't have (a folder into itself, a folder
     * that is gone, a name it refuses) leaves the item as it is there, which is answered, so the disk goes back to it.
     */
    public func placeFromDisk(_ id: String, in parentId: String?, name: String?) async throws -> Opened? {
        let met = try await held(id)
        guard var row = if let met { met } else { try await now(id) } else { return nil }
        if (parentId ?? row.node.parentId) != row.node.parentId || (name ?? row.name) != row.name,
           let folder = parentId ?? row.node.parentId, let there = try await collision(name ?? row.name, in: folder, except: id) {
            throw DiskCollision(existing: there)
        }
        for last in [false, true] {
            do {
                if let parentId, row.node.parentId != parentId { row = try await move(id, to: parentId) }
                if let name, row.name != name { row = try await rename(id, to: name) }
                if let folder = row.node.parentId { put(id, in: folder) }
                return row
            } catch where Self.refuses(error) {
                guard let fresh = try await now(id) else { return nil }
                // Renamed or moved elsewhere meanwhile: the person's own wish once more, over what is there now.
                if last { return fresh }
                row = fresh
                // The folder it goes to may have another key now; one that is gone leaves the item where it is.
                if let parentId, try await list(parentId) == nil { return fresh }
            }
        }
        return row
    }

    private static func refuses(_ error: Error) -> Bool {
        switch error {
        case DriveAPIError.stale, DriveAPIError.conflicted, DriveAPIError.notFound, DriveAPIError.trashed, DriveAPIError.forbidden, is CoreError: true
        case DriveAPIError.server(let status, _): (400 ..< 500).contains(status) && ![401, 408, 429].contains(status)
        default: false
        }
    }

    /* Into HushOS's trash, with everything in it; nothing is deleted for good from the disk. One that is gone already is done. */
    public func trashFromDisk(_ id: String, withContents: Bool) async throws {
        let met = try await held(id)
        guard let row = if let met { met } else { try await now(id) } else { return }
        // By the server's rows: one that doesn't open here is in the folder all the same. Something put in it between this and
        // the next line goes to the trash with it, and can be put back from there.
        if row.isFolder, !withContents, try await !listChildren(of: id).children.isEmpty { throw DiskFolderNotEmpty() }
        do { try await trash(id) } catch where DiskSaver<Vault>.gone(error) {
            guard try await now(id) == nil else { throw Self.askAgain }
        }
    }
}

private extension Optional where Wrapped == String {
    func orTop(_ vault: Vault) async throws -> String {
        if let self { return self }
        return try await vault.rootId()
    }
}
