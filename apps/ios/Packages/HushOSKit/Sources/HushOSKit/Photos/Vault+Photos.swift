import Foundation
import HushOSClient
import HushOSCore

/*
 * What the photos' keeper (`PhotoKeeper`) asks of the vault: the catalogue's files as the core's index takes them, a few
 * hundred at a time, and what their `photo` values open with. This account's own drive alone. The catalogue decides what is
 * there: nothing is asked of the server but the backup record, for the folders photos are backed up to.
 */
extension Vault {
    /*
     * Keeps this account's photos in step from now on, where the server has Photos switched on: what it said last until it
     * answers, so they are there without a network too. Where it hasn't, there is no keeper (`photoKeeper`), and nothing is
     * kept. `told` hears of every change, a few times a second at most. Throws where the server didn't answer: ask again.
     */
    public func keepPhotos(_ told: @escaping @Sendable (PhotoProgress) -> Void) async throws {
        if mirror?.document(photosOnKey) == Data("true".utf8) { try await beginPhotos(told) }
        guard try await api.photosOn() else { return await endPhotos() }
        try? mirror?.putDocument(photosOnKey, Data("true".utf8), gate: copyGate(familyWorkspace: nil))
        try await beginPhotos(told)
    }

    private var photosOnKey: String { "photos-on:\(session.userId)" }

    private func beginPhotos(_ told: @escaping @Sendable (PhotoProgress) -> Void) async throws {
        guard photoKeeper == nil else { return }
        let space = try await displayWorkspace().workspaceId
        guard photoKeeper == nil, sessionEnded() == nil else { return }
        let keeper = PhotoKeeper(space: space, vault: self, told: told)
        begin(keeper)
        await keeper.start()
    }

    private func endPhotos() async {
        let keeper = photoKeeper
        photoKeeper = nil
        photoNews.wake = nil
        opened.changed = nil
        try? mirror?.putDocument(photosOnKey, Data("false".utf8), gate: copyGate(familyWorkspace: nil))
        copySession.whileOpen { PhotoFile.wipe(photoFolder) }
        await keeper?.stop()
    }

    func begin(_ keeper: PhotoKeeper) {
        photoKeeper = keeper
        photoNews.wake = { [weak keeper] in keeper?.hear() }
        opened.changed = { [photoNews] in photoNews.row($0, was: $1, now: $2) }
        photoNews.everything()
    }

    /* A write here took it out of view, or brought it back, before its row says so. */
    func photoMoved(_ ref: NodeRef) {
        if opened[ref]?.isFolder ?? true { photoNews.everything() } else { photoNews.file(ref.nodeId) }
    }

    /* The drive was refused: its photos go with the rest of its copy, from the disk too, and the keeper begins again. */
    func forgetPhotos() {
        copySession.whileOpen { PhotoFile.wipe(photoFolder) }
        photoNews.everything()
    }

    /* The keeper's index: as this phone kept it, or an empty one. Throws where that can't be told just now. */
    func openPhotoIndex(_ space: String) throws -> PhotoIndex {
        guard copySession.stands else { throw CancellationError() }
        if let ended = sessionEnded() { throw ended }
        let account = try unlockAccount()
        let kept = try PhotoFile(space: space, in: photoFolder).read()
        return try photoIndex(owner: PhotoOwner(userId: session.userId, accountKey: account), workspaceId: space, sealed: kept)
    }

    /* Under the copies' lock, while the session stands: a sign-out's wipe comes before or after, and nothing is written behind it. */
    func keepPhotoIndex(_ space: String, _ sealed: Data, life: UInt64) -> Bool {
        guard life == driveRefusals else { return false }
        return copySession.whileOpen { PhotoFile(space: space, in: photoFolder).keep(sealed) } ?? false
    }

    /*
     * What changed since it was last asked; nil while the catalogue can't say it all (it is being built, was withdrawn, or the
     * drive was refused since `life`). It says so once it can, as news of everything.
     */
    func takePhotoNews(life: UInt64) -> (all: Bool, ids: Set<String>)? {
        guard life == driveRefusals, sessionEnded() == nil, catalogueWhole, catalogueFeed != nil else { return nil }
        let news = photoNews.take()
        if news.all { photoBackedUp = [:] }
        return (news.all, news.files)
    }

    /* Everything the tree has: walked a few hundred at a time (`photoRows`). Nil while it can't be told. */
    func photoFiles() -> [String]? {
        guard sessionEnded() == nil, catalogueWhole, let feed = catalogueFeed else { return nil }
        return feed.all(standing: .live)
    }

    /* As `ids` stand now: the files among them, and what isn't there to be seen any more. A row that waits to be opened is neither. */
    func photoRows(_ ids: [String], life: UInt64) -> (rows: [PhotoRow], gone: [String])? {
        guard life == driveRefusals, sessionEnded() == nil, let feed = catalogueFeed else { return nil }
        var rows: [PhotoRow] = []
        var gone: [String] = []
        for id in ids {
            switch standing(id, in: feed) {
            case .there(let item): photoRow(item, in: feed).map { rows.append($0) }
            case .gone: gone.append(id)
            case .unread: break
            }
        }
        return (rows, gone)
    }

    /* What the index asked for next, with the keys of their contents. */
    func photoValues(_ due: [PhotoDue], life: UInt64) -> (values: [PhotoValue], gone: [String])? {
        guard life == driveRefusals, sessionEnded() == nil, let feed = catalogueFeed else { return nil }
        var values: [PhotoValue] = []
        var gone: [String] = []
        for ask in due {
            switch standing(ask.id, in: feed) {
            case .there(let item):
                // Without a value now: it changed, and its row is on its way.
                guard let value = item.metadata.attributes[photoName], let version = item.node.currentVersion, let row = photoRow(item, in: feed) else { continue }
                values.append(PhotoValue(turn: ask.turn, row: row, objectId: version.objectId, value: value, contentKey: try? openVersion(item).content.key))
            case .gone: gone.append(ask.id)
            case .unread: break
            }
        }
        return (values, gone)
    }

    private enum Standing { case there(Opened), gone, unread }

    private func standing(_ id: String, in feed: HushOSClient.Feed) -> Standing {
        guard feed.place(id: id)?.standing == .live, let space = shownWorkspace?.workspaceId else { return .gone }
        if let item = own(id) { return .there(item) }
        return catalogueClosed[NodeRef(workspaceId: space, nodeId: id)] == nil ? .unread : .gone
    }

    private func photoRow(_ item: Opened, in feed: HushOSClient.Feed) -> PhotoRow? {
        guard let version = item.node.currentVersion, let folder = item.node.parentId, !item.isFolder else { return nil }
        // Never the row's own time, which a move changes too.
        let changed = parseDate(item.metadata.modified) ?? parseDate(version.createdAt) ?? parseDate(version.readyAt) ?? parseDate(item.node.createdAt)
        return PhotoRow(
            id: item.id, versionId: version.id, detailsVersion: UInt32(clamping: item.node.metadataVersion), name: item.name, mime: item.metadata.mime,
            folderId: folder, backedUp: isBackedUp(folder, in: feed), changedAt: Int64(((changed?.timeIntervalSince1970 ?? 0) * 1000).rounded()),
            thumbnail: item.hasPicture, hasValue: item.metadata.attributes[photoName] != nil
        )
    }

    /* Whether `folder` is one photos are backed up to, or stands in one at any depth. */
    private func isBackedUp(_ folder: String, in feed: HushOSClient.Feed) -> Bool {
        let backupFolders = knownBackupFolders()
        guard !backupFolders.isEmpty else { return false }
        var path: [String] = []
        var at: String? = folder.lowercased()
        var found = false
        while let id = at {
            if let known = photoBackedUp[id] { found = known; break }
            path.append(id)
            if backupFolders.contains(id) { found = true; break }
            at = feed.place(id: id)?.parent?.lowercased()
        }
        for id in path { photoBackedUp[id] = found }
        return found
    }

    /*
     * Which folders the account's devices back up to, asked again: a picture without a date of its own counts as a photo there.
     * While the record can't be read, or can't be gone by, what was known stays. Another answer is news of the whole tree.
     */
    func lookAtBackupFolders() async {
        guard let now = try? await foldersBackedUpTo(), now != knownBackupFolders() else { return }
        backupFolders = now
        // Kept, or every start would let go of those pictures and take them in again.
        if let data = try? JSONEncoder().encode(now) { try? mirror?.putDocument(backupFoldersKey, data, gate: copyGate(familyWorkspace: nil)) }
        photoNews.everything()
    }

    private var backupFoldersKey: String { "photo-folders:\(session.userId)" }

    private func knownBackupFolders() -> Set<String> {
        if let backupFolders { return backupFolders }
        let kept = mirror?.document(backupFoldersKey).flatMap { try? JSONDecoder().decode(Set<String>.self, from: $0) } ?? []
        backupFolders = kept
        return kept
    }

    /* Every device's folders, this drive's own; none where nothing was ever backed up. Nil while the record can't be gone by. */
    private func foldersBackedUpTo() async throws -> Set<String>? {
        let reading = try await readBackup()
        switch reading.state() {
        case .new: return []
        case .ready: return Set(reading.devices().flatMap(\.to).map { $0.folder.lowercased() })
        default: return nil
        }
    }
}

extension DriveAPI {
    /* Whether the server has Photos switched on. */
    func photosOn() async throws -> Bool {
        struct Says: Decodable { let photos: Bool? }
        return try await performPublic(try requestPublic("/capabilities"), as: Says.self).photos == true
    }
}
