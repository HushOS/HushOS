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
        WriteMarks.event(.rowAdded, mark)
        defer {
            rows.removeAll { $0.id == row.id }
            WriteMarks.end(.createFolder, mark)
        }
        let made = try await create()
        filed(made)
        return made
    }
}

/* An upload as the queue holds it now: its stage, by the queue's record id. */
public struct QueuedUpload: Sendable {
    public enum Stage: Sendable { case waiting, sending, finishing, done, failed }
    public let id: UUID
    public let stage: Stage

    public init(id: UUID, stage: Stage) {
        self.id = id
        self.stage = stage
    }
}

/*
 * Files on their way into a folder, drawn from the moment the queue takes them until the folder lists their real row,
 * kept apart from the transfer panel (whose finished rows go after a few seconds, or at once on Clear): a file is retired
 * the first time its folder lists its node, and never drawn again, so a move or a trash after that brings nothing back.
 * A replacement gets none (the file's own row stands); a failure or a cancel takes it off (the queue says why), and a Retry
 * draws it again while it is still waiting to land.
 */
@MainActor
@Observable
public final class PendingUploads {
    private struct Entry {
        let id: UUID
        let name: String
        let folderId: String
        var nodeId: String?
    }
    private var entries: [Entry] = []

    public init() {}

    public func queued(_ id: UUID, name: String, in folderId: String) {
        guard !entries.contains(where: { $0.id == id }) else { return }
        entries.append(Entry(id: id, name: name, folderId: folderId))
    }

    /* Landed as `nodeId`; nil (its row didn't open in this process) leaves nothing to wait for, so it goes. */
    public func landed(_ id: UUID, as nodeId: String?) {
        guard let index = entries.firstIndex(where: { $0.id == id }) else { return }
        if let nodeId { entries[index].nodeId = nodeId } else { entries.remove(at: index) }
    }

    /* Whether any landed file waits for its folder to list it (what `retire` would look at). */
    public var awaitingRows: Bool { entries.contains { $0.nodeId != nil } }

    /* Retires each landed file whose folder now lists its node: the real row has taken its place, for good. */
    public func retire(listed: (String) -> [Opened]?) {
        guard awaitingRows else { return }
        entries.removeAll { entry in
            guard let nodeId = entry.nodeId?.lowercased(), let rows = listed(entry.folderId) else { return false }
            return rows.contains { $0.id.lowercased() == nodeId }
        }
    }

    /* The folder's pending files, as the queue holds them now: a failed or cancelled one isn't drawn. */
    public func rows(in folderId: String, queue: [QueuedUpload]) -> [PendingRow] {
        let folder = folderId.lowercased()
        let mine = entries.filter { $0.folderId.lowercased() == folder }
        guard !mine.isEmpty else { return [] }
        let stages = Dictionary(queue.map { ($0.id, $0.stage) }, uniquingKeysWith: { first, _ in first })
        return mine.compactMap { entry in
            switch stages[entry.id] {
            case .failed: return nil
            // Off the queue: landed (and the panel let its row go) if a node was named, else cancelled or dropped.
            case nil: if entry.nodeId == nil { return nil }
            default: break
            }
            return PendingRow(id: "pending-upload-" + entry.id.uuidString, folderId: folderId, name: entry.name, kind: .file)
        }
    }

    public func reset() { entries = [] }
}

/* What a finished transfer changed on screen: an upload, its own folder; a keep, every list (its kept mark). */
public enum Landing: Sendable {
    case upload(id: UUID, folderId: String?, nodeId: String?)
    case keep

    /*
     * The folders to list again, of those listed and those whose first listing is under way (it may have read the folder
     * before the file landed): never every folder for one file.
     */
    public func folders(listed: some Collection<String>, loading: some Collection<String>) -> [String] {
        switch self {
        case .upload(_, let folderId, _):
            guard let folderId else { return [] }
            let id = folderId.lowercased()
            return (listed.first { $0.lowercased() == id } ?? loading.first { $0.lowercased() == id }).map { [$0] } ?? []
        case .keep:
            return Array(Set(listed).union(loading))
        }
    }
}

/*
 * Points of interest for the writes a person waits on, in Instruments and `log show --signpost`: `Create folder` from the
 * name given to its pending row added to the server's answer, `Upload start` from queued to its pending row added, the
 * begin answered and the file landed. The rows are added to the store there; SwiftUI draws them in its next pass.
 */
public enum WriteMarks {
    public enum Interval: Sendable { case createFolder, uploadStart }
    public enum Event: Sendable { case rowAdded, begun }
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
        case .rowAdded: marks.emitEvent("Row added", id: mark.id)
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
