import Foundation
import Observation
import os

/*
 * Rows a folder shows before the server has them: a new folder from the moment its name is given, and a file from the
 * moment the queue takes it. Each carries only what this device typed or picked (the name), never a node id or a key: it
 * opens nothing, offers no action and is never selected. The real row takes its place once the server confirms it.
 */
public struct PendingRow: Identifiable, Hashable, Sendable {
    public enum Kind: Hashable, Sendable { case folder, file }
    public let id: String
    public let folderId: String
    public let name: String
    public let kind: Kind
}

/*
 * New folders on their way. The row is drawn at once; `create` sends the folder; on an answer the real row is filed
 * (`filed`) before the pending one goes, so nothing blinks; on a failure the pending row goes and the error is the caller's
 * to say. The busy state is the caller's too: nothing here waits for a sync after the answer.
 */
@MainActor
@Observable
public final class PendingFolders {
    public private(set) var rows: [PendingRow] = []

    public init() {}

    public func rows(in folderId: String) -> [PendingRow] {
        rows.filter { $0.folderId.lowercased() == folderId.lowercased() }
    }

    public func create(named name: String, in folderId: String, filed: (Opened) -> Void, _ create: () async throws -> Opened) async throws -> Opened {
        let row = PendingRow(id: "pending-folder-" + UUID().uuidString, folderId: folderId, name: name, kind: .folder)
        let mark = WriteMarks.begin(.createFolder)
        rows.append(row)
        WriteMarks.event(.rowShown, mark)
        defer {
            rows.removeAll { $0.id == row.id }
            WriteMarks.end(.createFolder, mark)
        }
        let made = try await create()
        filed(made)
        return made
    }
}

/* An upload as the queue holds it, for its folder's pending row. */
public struct QueuedUpload: Sendable {
    public enum Stage: Sendable { case waiting, sending, finishing, done, failed }
    public let id: UUID
    public let name: String
    public let folderId: String?
    public let replacing: Bool
    public let stage: Stage
    /* The node the server gave it at begin (nil until sealed). */
    public let nodeId: String?

    public init(id: UUID, name: String, folderId: String?, replacing: Bool, stage: Stage, nodeId: String?) {
        self.id = id
        self.name = name
        self.folderId = folderId
        self.replacing = replacing
        self.stage = stage
        self.nodeId = nodeId
    }
}

extension PendingRow {
    /*
     * The queue's uploads into `folderId` that its list doesn't show yet: from queueing until the real row is listed. A
     * replacement has its row already; a failure leaves the folder (the queue's row says why and offers Retry).
     */
    public static func uploads(_ queue: [QueuedUpload], in folderId: String, listed: [Opened]) -> [PendingRow] {
        let shown = Set(listed.map { $0.id.lowercased() })
        return queue.compactMap { upload in
            guard upload.folderId?.lowercased() == folderId.lowercased(), !upload.replacing, upload.stage != .failed else { return nil }
            if let nodeId = upload.nodeId, shown.contains(nodeId.lowercased()) { return nil }
            // Landed without a node to look for (its row didn't open here): the folder's own listing has it.
            if upload.stage == .done, upload.nodeId == nil { return nil }
            return PendingRow(id: "pending-upload-" + upload.id.uuidString, folderId: folderId, name: upload.name, kind: .file)
        }
    }
}

/* What a finished transfer changed on screen: an upload, its own folder; a keep, every list (its kept mark). */
public enum Landing: Sendable {
    case upload(folderId: String?)
    case keep

    /* The loaded folders to list again: never every folder for one file. */
    public func folders(among loaded: some Collection<String>) -> [String] {
        switch self {
        case .upload(let folderId):
            guard let folderId else { return [] }
            return loaded.filter { $0.lowercased() == folderId.lowercased() }
        case .keep:
            return Array(loaded)
        }
    }
}

/*
 * Points of interest for the writes a person waits on, in Instruments and `log show --signpost`: `Create folder` from the
 * name given to the row shown to the server's answer, `Upload start` from queued to the row shown, the begin answered and
 * the file landed.
 */
public enum WriteMarks {
    public enum Interval: Sendable { case createFolder, uploadStart }
    public enum Event: Sendable { case rowShown, begun }
    public struct Mark: Sendable {
        let id: OSSignpostID
        let state: OSSignpostIntervalState
    }

    private static let marks = OSSignposter(subsystem: "com.hushos.app", category: .pointsOfInterest)

    public static func begin(_ interval: Interval) -> Mark {
        let id = marks.makeSignpostID()
        switch interval {
        case .createFolder: return Mark(id: id, state: marks.beginInterval("Create folder", id: id))
        case .uploadStart: return Mark(id: id, state: marks.beginInterval("Upload start", id: id))
        }
    }

    public static func event(_ event: Event, _ mark: Mark) {
        switch event {
        case .rowShown: marks.emitEvent("Row shown", id: mark.id)
        case .begun: marks.emitEvent("Upload begun", id: mark.id)
        }
    }

    public static func end(_ interval: Interval, _ mark: Mark) {
        switch interval {
        case .createFolder: marks.endInterval("Create folder", mark.state)
        case .uploadStart: marks.endInterval("Upload start", mark.state)
        }
    }

    /* The upload being begun in this task, whose begin's answer is marked on it (`Vault.begin`). */
    @TaskLocal public static var upload: Mark?
}
