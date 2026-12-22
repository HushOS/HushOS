import Foundation

/*
 * What becomes of a queued upload the server refused. Decided here, where tests reach it, because
 * a wrong answer deletes the only copy of someone's file: the queue moved it out of the picker.
 *
 * The server closes an upload a day after it began, and its hourly sweep then lets go of it. A
 * phone that was off for that day has the file, not an upload, so it begins again from the file.
 */
public enum UploadSetback: Equatable, Sendable {
    /* Nothing changed (no answer, a busy server, an address to sign again): looked at again later. */
    case wait
    /* The server closed the upload: begun again from the file the queue kept. */
    case startAgain
    /* Said on the upload's row. The file stays for Retry. */
    case fail

    /* An upload that can't be sent within a day would begin again for ever. Then Retry asks the person. */
    public static let limit = 3

    public static func of(_ error: Error, expiresAt: Date?, restarts: Int, in directory: URL, now: Date = Date()) -> UploadSetback {
        if Resumable.retryable(error) { return .wait }
        guard closed(error, expiresAt: expiresAt, now: now), restarts < limit, QueuedFile.isKept(in: directory) else { return .fail }
        return .startAgain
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

/*
 * The file a queued upload was given, beside its sealed parts (`part-N`) until it lands: the parts
 * go as they land, and only this one can be sealed again.
 */
public enum QueuedFile {
    public static func url(in directory: URL) -> URL { directory.appendingPathComponent("content") }

    public static func isKept(in directory: URL) -> Bool { FileManager.default.fileExists(atPath: url(in: directory).path) }

    /* What an attempt left goes, the file stays. A folder without the file has nothing to send again, so all of it goes. */
    public static func dropAttempt(in directory: URL) {
        let files = FileManager.default
        guard isKept(in: directory) else { try? files.removeItem(at: directory); return }
        for item in (try? files.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? [] where item.lastPathComponent != "content" {
            try? files.removeItem(at: item)
        }
    }
}
