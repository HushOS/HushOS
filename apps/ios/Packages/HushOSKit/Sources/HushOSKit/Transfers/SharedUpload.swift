import Foundation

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
     * Its files put where they last, before anything of it is sent. The note first: moving them takes no room then, and none lies
     * there without one. What the disk doesn't take stays where it was and goes from there.
     */
    public func keep(_ file: URL, video: URL?, in root: URL = ShareHandoff.transfers) -> (file: URL, video: URL?) {
        let folder = Unbacked.folder(root).appendingPathComponent(UUID().uuidString, isDirectory: true)
        func move(_ from: URL, _ to: URL) -> URL {
            guard (try? FileManager.default.moveItem(at: from, to: to)) != nil else { return from }
            Unbacked.protectFile(to)
            return to
        }
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            try JSONEncoder().encode(self).write(to: folder.appendingPathComponent(Self.note), options: .atomic)
        } catch {
            try? FileManager.default.removeItem(at: folder)
            return (file, video)
        }
        return (move(file, QueuedFile.url(in: folder)), video.map { move($0, folder.appendingPathComponent(Self.videoName)) })
    }

    /* Those of `owner` a stop left, the oldest first; another account's, and a note whose files are gone, go. */
    public static func kept(of owner: AccountOwner, in root: URL = ShareHandoff.transfers) -> [Kept] {
        let files = FileManager.default
        return ((try? files.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)) ?? []).compactMap { folder -> Kept? in
            guard let data = try? Data(contentsOf: folder.appendingPathComponent(note)) else { return nil }
            let video = folder.appendingPathComponent(videoName)
            let found = [QueuedFile.url(in: folder), video].map { files.fileExists(atPath: $0.path) ? $0 : nil }
            guard let note = try? JSONDecoder().decode(SharedUpload.self, from: data) else { return nil }
            guard note.owner == owner, found.contains(where: { $0 != nil }) else {
                try? files.removeItem(at: folder)
                return nil
            }
            return Kept(note: note, file: found[0], video: found[1])
        }.sorted { $0.note.addedAt < $1.note.addedAt }
    }

    /* A file that is there, or given up: with the last of an upload its folder goes too. Any other file just goes. */
    public static func drop(_ file: URL) {
        let files = FileManager.default, folder = file.deletingLastPathComponent()
        try? files.removeItem(at: file)
        answered(file)
        guard files.fileExists(atPath: folder.appendingPathComponent(note).path),
              ![QueuedFile.url(in: folder), folder.appendingPathComponent(videoName)].contains(where: { files.fileExists(atPath: $0.path) }) else { return }
        try? files.removeItem(at: folder)
    }

    /* The server is about to be asked to put it there. Only its answer says whether it did: a stop before that leaves it open (`UploadSetback.unsure`). */
    public static func asking(_ file: URL) { if isKept(file) { try? Data().write(to: asked(file)) } }
    public static func answered(_ file: URL) { if isKept(file) { try? FileManager.default.removeItem(at: asked(file)) } }
    public static func isUnsure(_ file: URL) -> Bool { isKept(file) && FileManager.default.fileExists(atPath: asked(file).path) }

    private static func asked(_ file: URL) -> URL { file.appendingPathExtension("asked") }
    private static func isKept(_ file: URL) -> Bool { FileManager.default.fileExists(atPath: file.deletingLastPathComponent().appendingPathComponent(note).path) }
}

extension Vault {
    /*
     * What a kept upload needs before it goes again, after a start that opened nothing of its share: its folder opened, and the
     * file it goes over, still at the version the person saw.
     */
    public func reopen(_ folderId: String, in given: String?, over replaced: SharedUpload.Replaced?) async throws -> Opened? {
        let workspaceId: String
        if let given { workspaceId = given } else { workspaceId = try await self.workspaceId(of: folderId) }
        if item(NodeRef(workspaceId: workspaceId, nodeId: folderId)) == nil || replaced != nil { _ = try await openListing(of: folderId, in: workspaceId) }
        guard let replaced else { return nil }
        guard let now = item(NodeRef(workspaceId: workspaceId, nodeId: replaced.id)) else { throw DriveAPIError.server(404, "This item no longer exists.") }
        guard now.node.currentVersion?.id == replaced.versionId else { throw DriveAPIError.server(409, KeyChangeWait.versionMoved) }
        return now
    }
}
