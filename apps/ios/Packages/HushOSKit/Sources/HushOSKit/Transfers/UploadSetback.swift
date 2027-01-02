import Foundation

/*
 * What becomes of a queued upload the server refused. Decided here, where tests reach it, because
 * a wrong answer deletes the only copy of someone's file: the queue moved it out of the picker.
 *
 * The server closes an upload a day after its addresses were last asked for, and its hourly sweep then lets go of it.
 * A phone that was off for that day has the file, not an upload, so it begins again from the file.
 */
public enum UploadSetback: Equatable, Sendable {
    /* Nothing changed (no answer, a busy server, an address to sign again): looked at again later. */
    case wait
    /* The server closed the upload: begun again from the file the queue kept. */
    case startAgain
    /* Said on the upload's row. The file stays for Retry. */
    case fail
    /*
     * The server was asked to finish it before and that answer never came; now it knows no such upload. It may have landed
     * and been deleted for good since, and a deleted file never comes back by itself: `unsureWords`, and Retry is the person's.
     */
    case unsure
    /* It landed. The server is asked to finish it once more, and answers with the file. */
    case landed
    /*
     * Its session ended meanwhile (Vault.close), which says nothing of the upload: left as the disk has it, as if the app had been
     * stopped at that moment. The same person's next session goes on from there.
     */
    case left

    /* An upload that can't be sent within a day would begin again for ever. Then Retry asks the person. */
    public static let limit = 3

    public static let unsureWords: Error = DriveAPIError.server(404, "This may have uploaded already. Check before you retry.")

    /* The server's no to the first question whether an upload is finished: it did not land. One it knows nothing of was never finished either. */
    public static func didNotLand(_ error: Error) -> Bool {
        if case DriveAPIError.notFound = error { return true }
        return Resumable.refused(error)
    }

    /* `asked`: the server was asked to finish this same upload before the request `error` answers. */
    public static func of(_ error: Error, expiresAt: Date?, restarts: Int, asked: Bool, in directory: URL, now: Date = Date()) -> UploadSetback {
        if Resumable.retryable(error) { return .wait }
        if asked, case DriveAPIError.notFound = error, QueuedFile.isKept(in: directory) { return .unsure }
        guard closed(error, expiresAt: expiresAt, now: now), restarts < limit, QueuedFile.isKept(in: directory) else { return .fail }
        return .startAgain
    }

    /*
     * The same once the server was told to let go of the upload: what it answered then is what holds. One that landed is never
     * sent again, and while nobody can say what became of it, nothing is sealed anew.
     */
    func settled(_ fate: DriveAPI.AbortFate, asked: Bool) -> UploadSetback {
        switch fate {
        case .finished: .landed
        case .finishing, .held, .unknown: .wait
        case .denied: .fail
        case .gone where asked: .unsure
        case .aborted, .gone: self
        }
    }

    /*
     * `expired` says it. Once swept, a new file's upload is a 404 and a replacement's a plain 409, the answers
     * a cancelled one gets too: those are the sweep's only past the time the server gave the upload.
     */
    static func closed(_ error: Error, expiresAt: Date?, now: Date) -> Bool {
        switch error {
        case DriveAPIError.server(409, DriveAPIError.uploadExpired): true
        case DriveAPIError.server(409, _), DriveAPIError.notFound: expiresAt.map { now >= $0 } ?? false
        default: false
        }
    }
}

/* The folder an upload was to go into is gone, by the server's own word (Vault.intoFolder): its Retry saves it in Files. Android says the same. */
public struct FolderGone: WordedError, Equatable {
    public static let words = "Its folder is gone. Retry saves it in Files."
    public init() {}
    public var errorDescription: String? { Self.words }

    /*
     * Where they go instead: My files (`root`), as new files, whatever they were to replace being gone with the folder.
     * `goals`: one upload, or a Live Photo's picture and its video, which keep one name.
     */
    public static func inFiles(_ goals: [UploadGoal], root: String, among taken: [String]) -> [UploadGoal] {
        guard let first = goals.first else { return [] }
        let name = UploadNames.freeName(first.name, live: goals.count > 1, among: taken)
        return zip(goals, UploadNames.both(name, goals.count > 1)).map { _, name in UploadGoal(folderId: root, name: name) }
    }
}

/* Where an upload goes and what it is there: a new file, or a new version of the file it replaces. */
public struct UploadGoal: Sendable, Equatable {
    public var folderId: String?
    public var family: FamilyUpload.Family?
    public var name: String
    public var replacingId: String?
    public var replacingVersionId: String?

    public init(folderId: String?, family: FamilyUpload.Family? = nil, name: String, replacingId: String? = nil, replacingVersionId: String? = nil) {
        self.folderId = folderId
        self.family = family
        self.name = name
        self.replacingId = replacingId
        self.replacingVersionId = replacingVersionId
    }
}

extension Vault {
    /*
     * What becomes of `sealed`, refused with `error`. The server lets go of one that is to begin again (closed, or `rekeyed`: a
     * key change reached it in flight), and of any it answers a 409 for: that is also said of one that landed or is finishing.
     */
    public func setback(of error: Error, on sealed: SealedUpload, rekeyed: Bool = false, restarts: Int, asked: Bool, in directory: URL,
                        now: Date = Date()) async -> UploadSetback {
        guard !isOver else { return .left }
        let judged = rekeyed && QueuedFile.isKept(in: directory) ? .startAgain
            : UploadSetback.of(error, expiresAt: sealed.expiresAt, restarts: restarts, asked: asked, in: directory, now: now)
        let conflict = if case DriveAPIError.server(409, _) = error { true } else { false }
        guard judged == .startAgain || conflict else { return judged }
        let fate = await api.abortUploadFate(uploadId: sealed.uploadId, workspaceId: sealed.workspaceId)
        return isOver ? .left : judged.settled(fate, asked: asked)
    }
}

/*
 * The file a queued upload was given, beside its sealed parts (`part-N`) until it lands: the parts
 * go as they land, and only this one can be sealed again.
 */
public enum QueuedFile {
    public static func url(in directory: URL) -> URL { directory.appendingPathComponent("content") }

    public static func isKept(in directory: URL) -> Bool { FileManager.default.fileExists(atPath: url(in: directory).path) }

    /*
     * The small picture of a file waiting to be sealed, made once however often it is looked at: a video's takes long. Beside the file,
     * so that it goes with it; empty where none could be made.
     */
    public static func preview(of file: URL, making make: @Sendable () async -> Data?) async -> Data? {
        if let made = try? Data(contentsOf: picture(of: file)) { return made.isEmpty ? nil : made }
        let made = await make()
        // Cancelled meanwhile, its folder is gone and nothing is left behind.
        try? (made ?? Data()).write(to: picture(of: file), options: .atomic)
        return made
    }

    static func dropPreview(of file: URL) { try? FileManager.default.removeItem(at: picture(of: file)) }

    private static func picture(of file: URL) -> URL { file.appendingPathExtension("preview") }

    /*
     * What an attempt left goes, the file stays. A folder without the file has nothing to send again, so all of it goes. Only
     * once the queue's record says so on disk (`saved`): until then the attempt, and the share sheet's note in it (ShareHandoff),
     * may be all that names the file, and one nothing names is swept.
     */
    public static func dropAttempt(in directory: URL, once saved: () -> Bool) {
        guard saved() else { return }
        let files = FileManager.default
        guard isKept(in: directory) else { try? files.removeItem(at: directory); return }
        for item in (try? files.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? [] where item.lastPathComponent != "content" {
            try? files.removeItem(at: item)
        }
    }
}
