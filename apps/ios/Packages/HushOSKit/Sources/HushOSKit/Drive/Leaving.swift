import Foundation
import HushOSCore

/*
 * A file on its way out of HushOS: the name, the version and where it came from of what really goes, never of the row that was
 * tapped. Whatever hands a file to another app, or saves it outside, goes through `DriveStore.handOver` with one.
 */
public struct Leaving: Hashable, Sendable {
    public let name: String
    let id: String?
    let version: String?
    /* Somebody sent it through a link; nil where that was never written down (kept by an earlier version of the app), which is asked about as if they had. */
    public let byLink: Bool?

    /* As its row has it, or an earlier version of it. `file`: its copy, whose name is the one another app sees. */
    public init(_ item: Opened, version: String? = nil, file: URL? = nil) {
        (name, id, self.version, byLink) = (file?.lastPathComponent ?? item.name, item.id, version ?? item.node.currentVersion?.id, item.sentBy != nil)
    }

    /* As it was kept. One kept before where it came from was written down goes by `row`, where that is of the version kept. */
    public init(_ entry: Offline.Entry, row: Opened?) {
        let same = row.flatMap { $0.node.currentVersion?.id == entry.versionId ? $0 : nil }
        (name, id, version, byLink) = (entry.name, entry.id, entry.versionId, entry.byLink ?? same.map { $0.sentBy != nil })
    }

    private init(name: String, id: String?, version: String?, byLink: Bool?) { (self.name, self.id, self.version, self.byLink) = (name, id, version, byLink) }

    /* An item of this archive on its way out by itself: it came as the archive did. */
    public func holding(_ name: String, at index: UInt32) -> Leaving { Leaving(name: name, id: id, version: "\(version ?? "")/\(index)", byLink: byLink) }

    /* A stranger may have sent it, and it can run on a computer. */
    var asks: Bool { byLink != false && nameCanRun(name: name) }
}

/* What the person said yes to, for as long as the app runs with this session: once for a name and version of a file. */
public struct RunAgreed {
    private var files: Set<Leaving> = []

    public init() {}
    public func asks(_ file: Leaving) -> Bool { file.asks && !files.contains(file) }
    public mutating func agree(_ file: Leaving) { files.insert(file) }

    public static func words(_ file: Leaving) -> String {
        file.byLink == nil ? "Someone with a link may have added this. Open it only if you expected it."
            : "Someone with the link added this. Open it only if you expected it."
    }
}
