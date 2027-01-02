import Foundation
import os

/*
 * An upload into somebody else's shared folder, which the app sends itself and not the queue: its file until it is there.
 * It may be all there is of a photo or a scan, so it lies in the queue's own folder, where no start sweeps it, with this note
 * beside it, and goes with the account like the queue's (AccountStore). A start that finds one gives it its row and Retry back.
 */
public struct SharedUpload: Codable, Sendable, Equatable {
    /* The file it goes over, and the version the person saw: a newer one is never overwritten. */
    public struct Replaced: Codable, Sendable, Equatable {
        public let id: String
        public let versionId: String?
        public init(id: String, versionId: String?) { (self.id, self.versionId) = (id, versionId) }
    }
    public struct File: Codable, Sendable, Equatable {
        public let name: String
        public let mime: String?
        public let replaced: Replaced?
        public let half: PhotoHalf?
        public init(name: String, mime: String?, replaced: Replaced?, half: PhotoHalf?) { (self.name, self.mime, self.replaced, self.half) = (name, mime, replaced, half) }
    }
    public let owner: AccountOwner
    public let folderId: String
    /* Nil where it couldn't be told: the person's own, as far as this phone knew. */
    public let workspaceId: String?
    public let file: File
    public let video: File?
    /* A Live Photo whose video couldn't come. */
    public let videoLeft: Bool
    public let addedAt: Date

    public init(owner: AccountOwner, folderId: String, workspaceId: String?, file: File, video: File?, videoLeft: Bool, addedAt: Date = Date()) {
        (self.owner, self.folderId, self.workspaceId, self.file, self.video, self.videoLeft, self.addedAt) = (owner, folderId, workspaceId, file, video, videoLeft, addedAt)
    }

    /* One found again. `file` is nil once a Live Photo's picture is there and only its video is left. */
    public struct Kept: Sendable {
        public let note: SharedUpload
        public let file: URL?
        public let video: URL?
    }

    static let note = "shared.json"
    private static let videoName = "video"

    /*
     * Its files put where they last, before anything of it is sent. In a folder no start reads (`placing`) until all of it is
     * there, the note first, which then gets its name in one step: a stop halfway never looks like a Live Photo whose picture is
     * there. What the disk doesn't take stays where it was and goes from there, both halves together. `between`: tests only.
     */
    public func keep(_ file: URL, video: URL?, in root: URL = ShareHandoff.transfers, between: () -> Void = {}) -> (file: URL, video: URL?) {
        let files = FileManager.default
        let folder = Unbacked.folder(root).appendingPathComponent(UUID().uuidString, isDirectory: true), placing = folder.appendingPathExtension(Self.placing)
        let here = (file: QueuedFile.url(in: placing), video: placing.appendingPathComponent(Self.videoName))
        do {
            try files.createDirectory(at: placing, withIntermediateDirectories: true)
            try JSONEncoder().encode(self).write(to: placing.appendingPathComponent(Self.note), options: .atomic)
            if let video { try files.moveItem(at: video, to: here.video) }
            between()
            try files.moveItem(at: file, to: here.file)
            for moved in [here.file] + (video == nil ? [] : [here.video]) { Unbacked.protectFile(moved) }
            try files.moveItem(at: placing, to: folder)
            return (QueuedFile.url(in: folder), video.map { _ in folder.appendingPathComponent(Self.videoName) })
        } catch {
            // Back to where they were; one that can't go back is where it is.
            func back(_ from: URL, _ to: URL) -> URL { !files.fileExists(atPath: from.path) || (try? files.moveItem(at: from, to: to)) != nil ? to : from }
            let left = (file: back(here.file, file), video: video.map { back(here.video, $0) })
            if !Self.holdsFile(placing) { try? files.removeItem(at: placing) }
            Self.refused.withLock { $0.append(Kept(note: self, file: left.file, video: left.video)) }
            return left
        }
    }

    /*
     * What the disk didn't take, while this process runs: a scan is nowhere else, and one whose drive closed under it is found by
     * this alone.
     */
    private static let refused = OSAllocatedUnfairLock<[Kept]>(initialState: [])

    /* The extension of a folder still being filled. */
    static let placing = "placing"

    private static func holdsFile(_ folder: URL) -> Bool {
        [QueuedFile.url(in: folder), folder.appendingPathComponent(videoName)].contains { FileManager.default.fileExists(atPath: $0.path) }
    }

    /* Those of `owner` a stop or a lock left, the oldest first; another account's, and a note whose files are gone, go. */
    public static func kept(of owner: AccountOwner, in root: URL = ShareHandoff.transfers) -> [Kept] {
        let files = FileManager.default
        @Sendable func there(_ file: URL?) -> URL? { file.flatMap { FileManager.default.fileExists(atPath: $0.path) ? $0 : nil } }
        let refused = refused.withLock { all in
            all = all.map { Kept(note: $0.note, file: there($0.file), video: there($0.video)) }.filter { $0.file != nil || $0.video != nil }
            return all.filter { $0.note.owner == owner }
        }
        let noted = ((try? files.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)) ?? []).compactMap { folder -> Kept? in
            guard folder.pathExtension != placing, let data = try? Data(contentsOf: folder.appendingPathComponent(note)) else { return nil }
            let video = folder.appendingPathComponent(videoName)
            let found = [QueuedFile.url(in: folder), video].map { files.fileExists(atPath: $0.path) ? $0 : nil }
            guard let note = try? JSONDecoder().decode(SharedUpload.self, from: data) else { return nil }
            guard note.owner == owner, found.contains(where: { $0 != nil }) else {
                try? files.removeItem(at: folder)
                return nil
            }
            return Kept(note: note, file: found[0], video: found[1])
        }
        return (noted + refused).sorted { $0.note.addedAt < $1.note.addedAt }
    }

    /* A file that is there, or given up: with the last of an upload its folder goes too. Any other file just goes. */
    public static func drop(_ file: URL) {
        let files = FileManager.default, folder = file.deletingLastPathComponent()
        try? files.removeItem(at: file)
        answered(file)
        guard files.fileExists(atPath: folder.appendingPathComponent(note).path), !holdsFile(folder) else { return }
        try? files.removeItem(at: folder)
    }

    /*
     * The server is about to be asked to put it there. Only its answer says whether it did: a stop before that leaves it open
     * (`UploadSetback.unsure`). Throws where the phone can't note it, and then it isn't asked.
     */
    public static func asking(_ file: URL) throws { if isKept(file) { try Data().write(to: asked(file)) } }
    public static func answered(_ file: URL) { if isKept(file) { try? FileManager.default.removeItem(at: asked(file)) } }
    public static func isUnsure(_ file: URL) -> Bool { isKept(file) && FileManager.default.fileExists(atPath: asked(file).path) }

    private static func asked(_ file: URL) -> URL { file.appendingPathExtension("asked") }
    /*
     * Uploads that stopped with their drive: they go, but for those that only wait for the app to be unlocked (`locked`) and are
     * found then (`kept`). Whether any went.
     */
    public static func stopped(_ copies: [URL], locked: Bool) -> Bool {
        let going = locked ? copies.filter { !isKept($0) && !wasRefused($0) } : copies
        going.forEach(drop)
        return !going.isEmpty
    }

    private static func wasRefused(_ file: URL) -> Bool { refused.withLock { $0.contains { $0.file == file || $0.video == file } } }
    private static func isKept(_ file: URL) -> Bool { FileManager.default.fileExists(atPath: file.deletingLastPathComponent().appendingPathComponent(note).path) }
}

extension Vault {
    /*
     * Sends one, for the first time or again: into the very folder it was picked for, in its own drive (`drive`; nil where that
     * couldn't be told), over the file it was to replace while that is still in this folder at the version the person saw. Its
     * file goes the moment it is there: a Live Photo's picture before its video lands, or a stop between the two sends it twice.
     * `room`: who waits while the server makes room; the folder and the file it goes over are looked up anew after each pause.
     */
    public func uploadKept(_ file: URL, name: String, mime: String?, in folderId: String, of drive: String?, over replaced: SharedUpload.Replaced?,
                           thumbnail: Data? = nil, half: PhotoHalf? = nil, room: RoomWait? = nil, progress: @Sendable (Double) -> Void = { _ in }, ready: LivePhoto.Ready? = nil) async throws {
        do {
            try await onceRoom(room, into: folderId, of: drive) {
                let (folder, replacing) = try await reopen(folderId, in: drive, over: replaced)
                _ = try await upload(source: .file(file), name: name, mime: mime, in: folderId, replacing: replacing, thumbnail: thumbnail, signing: (.own, .own),
                                     attributes: [:], half: half, moveOf: nil, ready: {
                    try await ready?()
                    try SharedUpload.asking(file)
                }, progress: progress, held: folder)
            }
        } catch is UploadLanded {
            // On the server; only its row couldn't be looked up. Done, never a failure offering to send it again.
        }
        SharedUpload.drop(file)
    }

    /* Its folder, opened where a start opened nothing of its share yet, and the file it goes over. */
    private func reopen(_ folderId: String, in drive: String?, over replaced: SharedUpload.Replaced?) async throws -> (NodeRef, Opened?) {
        let workspaceId: String
        if let drive { workspaceId = drive } else { workspaceId = try await self.workspaceId(of: folderId) }
        let folder = NodeRef(workspaceId: workspaceId, nodeId: folderId)
        let listed = item(folder) == nil || replaced != nil ? try await openListing(of: folderId, in: workspaceId).listing.children : []
        guard item(folder) != nil else { throw DriveAPIError.server(404, "This folder no longer exists.") }
        guard let replaced else { return (folder, nil) }
        // By this listing: the row held may be of the folder the file was moved to since.
        guard listed.contains(where: { $0.id == replaced.id }), let now = item(NodeRef(workspaceId: workspaceId, nodeId: replaced.id)) else {
            throw DriveAPIError.server(404, "This item no longer exists.")
        }
        guard now.node.currentVersion?.id == replaced.versionId else { throw DriveAPIError.server(409, KeyChangeWait.versionMoved) }
        return (folder, now)
    }
}
