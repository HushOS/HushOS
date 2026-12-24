import Foundation

/*
 * The index as this phone keeps it between two starts, one file for each space and out of backups, sealed by the core under the
 * account key. Whether it is there is one answer, and that it couldn't be read just now another: the first begins an empty
 * index, the second is tried again, so a phone not unlocked yet since it started never loses what it had read.
 */
struct PhotoFile {
    static let path = "local/photo-index"
    static var folder: URL { Unbacked.local.appendingPathComponent("photo-index", isDirectory: true) }

    let url: URL
    init(space: String, in folder: URL = Self.folder) { url = folder.appendingPathComponent(space.lowercased()) }

    func read() throws -> Data? {
        do { return try Data(contentsOf: url) } catch CocoaError.fileReadNoSuchFile { return nil }
    }

    /* Beside the old one and then in its place: a stopped app leaves a whole one. False where the disk refused. */
    func keep(_ sealed: Data) -> Bool {
        Unbacked.folder(url.deletingLastPathComponent())
        do {
            try sealed.write(to: url, options: .atomic)
        } catch { return false }
        Unbacked.protectFile(url)
        return true
    }

    /* Whether nothing is left of it. */
    @discardableResult
    static func wipe(_ folder: URL) -> Bool {
        do { try FileManager.default.removeItem(at: folder) } catch CocoaError.fileNoSuchFile {} catch { return false }
        return true
    }
}
