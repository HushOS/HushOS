import Foundation
import HushOSClient
import HushOSCore

/*
 * What the photos' keeper (`PhotoKeeper`) asks of the vault: the catalogue's files as the core's index takes them, a few
 * hundred at a time, and what their `photo` values open with. This account's own drive alone. The catalogue decides what is
 * there: nothing is asked of the server but the backup record, for the folders photos are backed up to.
 */
struct PhotoBook {
    let space: String
    let index: PhotoIndex
    /* `Vault.photoLife` and `Mirror.driveRefusals` from before it was opened. */
    let life: UInt64
    let asked: Int
}

extension Vault {
    /*
     * Keeps this account's photos in step from now on, where the server has Photos switched on: what it said last until it
     * answers, so they are there without a network too. Where it hasn't, there is no keeper (`photoKeeper`), and nothing is
     * kept. `told` hears of every change, a few times a second at most. Throws where the server didn't answer: ask again.
     */
    public func keepPhotos(_ told: @escaping @Sendable (PhotoProgress?) -> Void) async throws {
        try await keptPhotos(told)
        let on = try await api.photosOn()
        guard !isOver else { throw SessionOver() }
        if !on { await endPhotos() }
        // Written first, or the keeper couldn't keep what it reads; that it couldn't be is said once there is a keeper.
        let written = Result { try mirror?.putPhotos(on, as: photosOnKey, gate: copyGate(familyWorkspace: nil)) }
        if on { try await beginPhotos(told) }
        try written.get()
    }

    /* The first half of it, with nothing asked of the server: as it said last. */
    @discardableResult
    public func keptPhotos(_ told: @escaping @Sendable (PhotoProgress?) -> Void) async throws -> PhotoKeeper? {
        if mirror?.hasPhotos(photosOnKey) == true { try await beginPhotos(told) }
        return photoKeeper
    }

    private var photosOnKey: String { "photos-on:\(session.userId)" }

    private func beginPhotos(_ told: @escaping @Sendable (PhotoProgress?) -> Void) async throws {
        guard photoKeeper == nil else { return }
        let space = try await displayWorkspace().workspaceId
        guard photoKeeper == nil, sessionEnded() == nil else { return }
        let keeper = PhotoKeeper(space: space, vault: self, told: told)
        begin(keeper)
        await keeper.start()
    }

    private func endPhotos() async {
        let keeper = photoKeeper
        letGoOfPhotos()
        await keeper?.stop()
    }

    /* Nothing keeps them any more; the session's end here comes this way too (`letGo`). What is on the disk isn't touched. */
    func letGoOfPhotos() {
        if let photoKeeper { Task { await photoKeeper.stop() } }
        photoKeeper = nil
        photoNews.wake = nil
        opened.changed = nil
        (backupFolders, photoBackedUp) = (nil, [:])
    }

    func begin(_ keeper: PhotoKeeper) {
        photoKeeper = keeper
        photoNews.wake = { [weak keeper] in keeper?.hear() }
        opened.changed = { [photoNews] in photoNews.row($0, was: $1, now: $2) }
        photoNews.everything()
    }

    /* A write here took it out of view, or brought it back, before its row says so. */
    func photoMoved(_ ref: NodeRef) {
        guard let row = opened[ref] else { return photoNews.moved(ref.nodeId) }
        if row.isFolder { photoNews.everything() } else { photoNews.file(ref.nodeId) }
    }

    /* The drive was refused (its index went from the disk with the rest of its copy), or is another one: the keeper opens one anew. */
    func beginPhotosAgain() {
        photoLife &+= 1
        // As the disk has them: they went from there with the index.
        (backupFolders, photoBackedUp) = (nil, [:])
        photoNews.everything()
    }

    /*
     * The index of the drive the screens show, or of `last` while none is: as this phone kept it, or an empty one. Throws where
     * that can't be told just now, and while a refused drive's copy is still on the disk.
     */
    func openPhotoIndex(_ last: String) throws -> PhotoBook {
        if let ended = sessionEnded() { throw copySession.stands ? ended : CancellationError() }
        // The refusals first: whoever takes the index away after this, in any process, has moved them.
        guard let mirror, refusedCopyGone(), let asked = mirror.driveRefusals else { throw Mirror.PhotosUnkept() }
        let space = shownWorkspace?.workspaceId ?? last
        let owner = PhotoOwner(userId: session.userId, accountKey: try unlockAccount())
        return PhotoBook(space: space, index: try photoIndex(owner: owner, workspaceId: space, sealed: try mirror.photoIndex(of: space)), life: photoLife, asked: asked)
    }

    /* Whether it was kept; `Mirror.keepPhotoIndex` says when it isn't. */
    func keepPhotoIndex(_ book: PhotoBook, _ sealed: Data) -> Bool {
        guard !isOver, book.life == photoLife, let mirror else { return false }
        return (try? mirror.keepPhotoIndex(book.space, sealed, on: photosOnKey, gate: copyGate(familyWorkspace: nil), asked: book.asked)) != nil
    }

    /*
     * The tree, while it can say all that is in the drive: not while it is built, was withdrawn, or lacks some of it, nor once
     * the drive was refused or is another one (`life`). A refusal another process heard is found out here too. The feed is asked
     * itself: a page it missed is found in the middle of a sync, and `catalogueWhole` says so only after it.
     */
    private func photoFeed(_ life: UInt64) -> HushOSClient.Feed? {
        guard catalogueStands(), life == photoLife else { return nil }
        return catalogueFeed.flatMap { $0.whole() ? $0 : nil }
    }

    /* All of it is looked through again. */
    func photosAgain() { photoNews.everything() }

    /* Whether a walk under way named all there is. */
    func photosStand(_ life: UInt64) -> Bool { photoFeed(life) != nil }

    /*
     * What changed since it was last asked; nil while the catalogue can't say it all. It says so once it can, as news of everything.
     * For the keeper there is now alone: one that was stopped while it waited to ask would take the next one's news with it.
     */
    func takePhotoNews(_ keeper: PhotoKeeper, life: UInt64) -> (all: Bool, ids: Set<String>)? {
        guard photoKeeper === keeper, photosStand(life) else { return nil }
        let news = photoNews.take()
        if news.all { photoBackedUp = [:] }
        return (news.all, news.files)
    }

    /* Everything the tree has: walked a few hundred at a time (`photoRows`). Nil while it can't be told. */
    func photoFiles(life: UInt64) -> [String]? { photoFeed(life)?.all(standing: .live) }

    /* The photos on the screen, by id: their rows are opened before the rest, while this phone's copy is still opening. */
    public func wantPhotos(_ ids: [String]) {
        guard catalogueState != .ready else { return }
        feedClient?.wantRows(ids: ids)
        openWanted = true
    }

    /*
     * A photo's own row, for whatever is done with it: its picture, opening it. The index is only a copy, so it is the tree that
     * says whether it is still there, and the tree only while it stands (`catalogueStands`), asked at every look. `gone`: not
     * there as it was drawn, in the Trash or replaced by another version. `unread`: its row isn't open yet, and it may be asked for again.
     */
    public enum PhotoRowNow: Sendable { case there(Opened), gone, unread }

    public func photo(_ id: String, version: String) async -> PhotoRowNow {
        let look = { () -> PhotoRowNow in
            guard self.catalogueStands(), let feed = self.openingFeed else { return .unread }
            return self.photo(id, version: version, in: feed)
        }
        let found = await whileOpening { () -> PhotoRowNow? in
            let now = look()
            if case .unread = now { return nil }
            return now
        }
        return found ?? look()
    }

    /* Those of them that are there as they were drawn, in their order: the photos on either side of one that is opened. */
    public func photos(_ drawn: [Photo]) -> [Opened] {
        guard catalogueStands(), let feed = openingFeed else { return [] }
        return drawn.compactMap { if case .there(let item) = photo($0.id, version: $0.versionId, in: feed) { item } else { nil } }
    }

    private func photo(_ id: String, version: String, in feed: HushOSClient.Feed) -> PhotoRowNow {
        switch standing(id, in: feed) {
        case .there(let item): item.node.trashedAt == nil && item.node.currentVersion?.id == version ? .there(item) : .gone
        case .gone: .gone
        case .unread: .unread
        }
    }

    /* As `ids` stand now: the files among them, and what isn't there to be seen any more. A row that waits to be opened is neither, and `away` says there was one. */
    func photoRows(_ ids: [String], life: UInt64) -> (rows: [PhotoRow], gone: [String], away: Bool)? {
        guard let feed = photoFeed(life) else { return nil }
        var away = false
        var rows: [PhotoRow] = []
        var gone: [String] = []
        for id in ids {
            switch standing(id, in: feed) {
            case .there(let item): photoRow(item, in: feed).map { rows.append($0) }
            case .gone: gone.append(id)
            case .unread: away = true
            }
        }
        return (rows, gone, away)
    }

    /* What the index asked for next, with the keys of their contents. `left`: nothing can be said of these just now. */
    func photoValues(_ due: [PhotoDue], life: UInt64) -> (values: [PhotoValue], gone: [String], left: [String])? {
        guard let feed = photoFeed(life) else { return nil }
        var values: [PhotoValue] = []
        var gone: [String] = []
        var left: [String] = []
        for ask in due {
            switch standing(ask.id, in: feed) {
            case .there(let item):
                // Without a value now: it changed, and its row is on its way.
                guard let value = item.metadata.attributes[photoName], let version = item.node.currentVersion, let row = photoRow(item, in: feed) else {
                    left.append(ask.id)
                    continue
                }
                values.append(PhotoValue(turn: ask.turn, row: row, objectId: version.objectId, value: value, contentKey: try? openVersion(item).content.key))
            case .gone: gone.append(ask.id)
            case .unread: left.append(ask.id)
            }
        }
        return (values, gone, left)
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
    func lookAtBackupFolders(_ book: PhotoBook) async {
        guard let now = try? await foldersBackedUpTo(), photoKeeper != nil, book.life == photoLife, now != knownBackupFolders() else { return }
        backupFolders = now
        // Kept, or every start would let go of those pictures and take them in again.
        keepPhotoFolders(book, now)
        photoNews.everything()
    }

    /* Whether they were kept: as the index is, and not once it wouldn't be. */
    @discardableResult
    func keepPhotoFolders(_ book: PhotoBook, _ folders: Set<String>) -> Bool {
        guard !isOver, book.life == photoLife, let mirror, let data = try? JSONEncoder().encode(folders) else { return false }
        return (try? mirror.keepPhotoFolders(data, as: Mirror.photoFoldersKey(session.userId), on: photosOnKey, gate: copyGate(familyWorkspace: nil), asked: book.asked)) != nil
    }

    private func knownBackupFolders() -> Set<String> {
        if let backupFolders { return backupFolders }
        let kept = mirror?.document(Mirror.photoFoldersKey(session.userId)).flatMap { try? JSONDecoder().decode(Set<String>.self, from: $0) } ?? []
        backupFolders = kept
        return kept
    }
}

extension DriveAPI {
    /* Whether the server has Photos switched on. */
    func photosOn() async throws -> Bool {
        struct Says: Decodable { let photos: Bool? }
        return try await performPublic(try requestPublic("/capabilities"), as: Says.self).photos == true
    }
}
