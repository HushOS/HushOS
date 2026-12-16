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
 *
 * The folder's id is minted on this device before it is sent (`create` is handed `minted` to tell it). A listing that holds
 * that node before the answer comes (one read after the server took it) draws the real row, so the pending one is no longer
 * drawn (`listing`), matched by id and never by name. Once drawn, the real row stays until the answer: every listing still
 * out then began before the answer, and one that lacks it (read before the server took it, landing later) gets it back.
 */
@MainActor
@Observable
public final class PendingFolders {
    public private(set) var rows: [PendingRow] = []
    /* Each pending row's minted node id, told from the vault's actor before the creation is sent. */
    @ObservationIgnored private let minted = OSAllocatedUnfairLock<[String: String]>(initialState: [:])
    /* A pending row's real row, as a listing shown before the answer held it: drawn in its place until the answer. */
    private var seen: [String: Opened] = [:]

    public init() {}

    /* What a folder draws as pending: none whose real row a listing already drew. */
    public func rows(in folderId: String) -> [PendingRow] {
        rows.filter { $0.folderId.lowercased() == folderId.lowercased() && seen[$0.id] == nil }
    }

    /* The node id minted for a pending row, once its creation is about to be sent. */
    public func node(of row: PendingRow) -> String? { minted.withLock { $0[row.id] } }

    /*
     * A listing of `folderId` the screen accepted (none begun since showed first), as it is about to be drawn: a pending
     * folder whose minted node it holds is drawn by that row from now on, and one whose real row an earlier listing drew is
     * put back into a listing that lacks it (it began before the answer, which is still out). Returns the rows to draw.
     */
    public func listing(_ items: [Opened], in folderId: String) -> [Opened] {
        let folder = folderId.lowercased()
        let mine = rows.filter { $0.folderId.lowercased() == folder }
        guard !mine.isEmpty else { return items }
        let nodes = minted.withLock { held in mine.compactMap { row in held[row.id].map { (row: row.id, node: $0.lowercased()) } } }
        guard !nodes.isEmpty else { return items }
        let byId = Dictionary(items.map { ($0.id.lowercased(), $0) }, uniquingKeysWith: { first, _ in first })
        var drawn = items
        for (row, node) in nodes {
            if let real = byId[node] {
                if seen[row]?.node.isOlder(than: real.node) != false { seen[row] = real }
            } else if let real = seen[row] {
                drawn.append(real)
            }
        }
        return drawn
    }

    public func create(named name: String, in folderId: String, filed: (Opened) -> Void,
                       _ create: (_ minted: @escaping @Sendable (String) -> Void) async throws -> Opened) async throws -> Opened {
        let row = PendingRow(id: "pending-folder-" + UUID().uuidString, folderId: folderId, name: name, kind: .folder)
        let mark = WriteMarks.begin(.createFolder)
        rows.append(row)
        WriteMarks.event(.rowAdded, mark)
        defer {
            rows.removeAll { $0.id == row.id }
            seen[row.id] = nil
            minted.withLock { $0[row.id] = nil }
            WriteMarks.end(.createFolder, mark)
        }
        let made = try await create { [minted] id in minted.withLock { $0[row.id] = id } }
        filed(made)
        return made
    }
}

/* An upload as the queue holds it now, for its folder's pending row. */
public struct QueuedUpload: Sendable, Equatable {
    public enum Stage: Sendable { case waiting, sending, finishing, done, failed }
    public let id: UUID
    public let name: String
    public let folderId: String?
    public let replacing: Bool
    public let stage: Stage
    /* The node the server gave it at begin, in its drive (nil until sealed). */
    public let node: NodeRef?
    /* Whose upload it is (the queue record's owner). */
    public let owner: AccountOwner?

    public init(id: UUID, name: String, folderId: String?, replacing: Bool, stage: Stage, node: NodeRef?, owner: AccountOwner?) {
        self.id = id
        self.name = name
        self.folderId = folderId
        self.replacing = replacing
        self.stage = stage
        self.node = node
        self.owner = owner
    }

    /* Drawn for `account` (the drive showing it): its own new file only, never another account's, never a replacement. */
    func drawn(for account: AccountOwner?) -> Bool {
        !replacing && folderId != nil && TransferOwnership.of(owner, signedIn: account) == .run
    }
}

/*
 * Files on their way into a folder, read from the queue as it is now (so an upload restored at a relaunch, or handed over by
 * Save to HushOS, is drawn like one picked here), kept apart from the transfer panel: a landed file stays drawn after the
 * panel lets its row go, until it is retired for good. It is retired the first time its folder lists its node (opened or
 * not, landed or not yet acknowledged), when its row didn't open in this process, or when its node is confirmed moved
 * elsewhere or gone. A listing that lacks it proves nothing. A replacement gets none (the file's own row stands), nor does
 * another account's upload: each is checked against the account of the drive showing it (`account`), landed ones too; a
 * failure or a cancel takes it off (the queue says why), and a Retry draws it again.
 */
@MainActor
@Observable
public final class PendingUploads {
    /* Landed, still waiting for their row, in the order they landed: the queue's last word on them. */
    private var landedUploads: [UUID: (order: Int, upload: QueuedUpload)] = [:]
    private var landings = 0
    private var retired: Set<UUID> = []
    /* Node ids looked up in listings: what a listing's retirement costs (linear: one per file waiting). */
    @ObservationIgnored private(set) var probes = 0

    /* The account whose drive this draws: nothing of another account's is kept or drawn. */
    public var account: AccountOwner?

    public init(account: AccountOwner? = nil) { self.account = account }

    /* The queue says it landed; `opened` false: its row didn't open in this process, so there is no row to wait for. */
    public func landed(_ upload: QueuedUpload, opened: Bool) {
        guard upload.drawn(for: account), !retired.contains(upload.id) else { return }
        if !opened || upload.node == nil {
            retire(upload.id)
            return
        }
        landings += 1
        landedUploads[upload.id] = (landedUploads[upload.id]?.order ?? landings, upload)
    }

    /* What may still be drawn: the queue's own files, then landed ones the queue has let go of. */
    private func waiting(_ queue: [QueuedUpload]) -> [QueuedUpload] {
        let queued = Set(queue.map(\.id))
        let gone = landedUploads.values.filter { !queued.contains($0.upload.id) && !retired.contains($0.upload.id) && $0.upload.drawn(for: account) }
            .sorted { $0.order < $1.order }
        return queue.filter { $0.drawn(for: account) && !retired.contains($0.id) } + gone.map(\.upload)
    }

    /*
     * A listing of `folderId` (its rows and the ones that don't open here): every file waiting for it whose node it holds is
     * retired. Linear in the listing and the queue.
     */
    public func listed(_ nodeIds: some Sequence<String>, in folderId: String, queue: [QueuedUpload]) {
        let folder = folderId.lowercased()
        let candidates = waiting(queue).filter { $0.folderId?.lowercased() == folder && $0.node != nil }
        guard !candidates.isEmpty else { return }
        let ids = Set(nodeIds.map { $0.lowercased() })
        for upload in candidates {
            guard let node = upload.node else { continue }
            probes += 1
            if ids.contains(node.nodeId.lowercased()) { retire(upload.id) }
        }
        prune(queue)
    }

    /*
     * The landed files waiting with a node, and the folder each is drawn in: what a store asks the vault about (`settle`).
     * Only landed ones: a file still on its way, or failed, has no row anywhere to stand.
     */
    public func awaiting(_ queue: [QueuedUpload]) -> [(id: UUID, folderId: String, node: NodeRef)] {
        waiting(queue).compactMap { upload in
            guard upload.stage == .done, let folderId = upload.folderId, let node = upload.node else { return nil }
            return (upload.id, folderId, node)
        }
    }

    /*
     * Where the vault says its node stands now: trashed, gone, or live in another folder retires it; live in its own folder
     * or not held here says nothing (its folder's listing will).
     */
    public func settle(_ id: UUID, drawnIn folderId: String, standing: RowStanding) {
        switch standing {
        case .held, .removed: retire(id)
        case .live(let row): if row.node.parentId?.lowercased() != folderId.lowercased() { retire(id) }
        case .absent: break
        }
    }

    /* The folder's pending files: a failed one isn't drawn. */
    public func rows(in folderId: String, queue: [QueuedUpload]) -> [PendingRow] {
        let folder = folderId.lowercased()
        return waiting(queue).compactMap { upload in
            guard upload.folderId?.lowercased() == folder, upload.stage != .failed else { return nil }
            return PendingRow(id: "pending-upload-" + upload.id.uuidString, folderId: folderId, name: upload.name, kind: .file)
        }
    }

    public func reset() {
        landedUploads = [:]
        retired = []
    }

    private func retire(_ id: UUID) {
        retired.insert(id)
        landedUploads[id] = nil
    }

    /* A retired id is kept only while the queue still holds its record (a done row lingers): nothing else could bring it back. */
    private func prune(_ queue: [QueuedUpload]) {
        guard retired.count > 64 else { return }
        let queued = Set(queue.map(\.id))
        retired = retired.filter { queued.contains($0) }
    }
}

/*
 * Landings told to whoever draws them: an upload's that comes before anything listens (a background launch finishing it
 * before a drive is on screen) is kept and handed over when a listener comes, once.
 */
@MainActor
public final class LandingRelay {
    private var waiting: [Landing] = []
    private var listener: (@MainActor (Landing) -> Void)?

    public init() {}

    public func land(_ landing: Landing) {
        if let listener { return listener(landing) }
        // A keep before any drive is on screen changes nothing a first listing won't show.
        if case .upload = landing { waiting.append(landing) }
    }

    /* Listens from now on, after the landings that came before it. Nil stops listening (they are kept again). */
    public func listen(_ listener: (@MainActor (Landing) -> Void)?) {
        self.listener = listener
        guard let listener, !waiting.isEmpty else { return }
        let earlier = waiting
        waiting = []
        for landing in earlier { listener(landing) }
    }
}

/*
 * Folders made here while their parent's first listing is still out (a parent already listed takes the row itself): drawn as
 * real rows meanwhile (an older listing in flight is refused, `ListingOrder`), known by id, and merged once into the listing
 * that lands. One that leaves meanwhile (a move or a trash from here) goes, as do a family's when the family is cleared, and
 * all of them when the session changes.
 */
public struct ConfirmedFolders: Sendable {
    private var held: [Opened] = []

    public init() {}

    public var isEmpty: Bool { held.isEmpty }

    /* `parentListed`: its parent's rows are on screen, and take it there: nothing is held (or kept from before). */
    public mutating func confirm(_ made: Opened, parentListed: Bool) {
        held.removeAll { $0.ref == made.ref }
        if !parentListed { held.append(made) }
    }

    /*
     * A create's answer, filed in `folder`, whose rows on screen are `listed` (nil while its first listing is out): they take
     * it now, or it is held and drawn as a real row until that listing lands. Either way a listing of `folder` begun before
     * this answer read the folder without it, so it shows nothing when it lands (`order`). Returns the rows to show, or nil
     * when they stay as they are.
     */
    public mutating func file(_ made: Opened, in folder: String, listed: [Opened]?, order: inout ListingOrder) -> [Opened]? {
        confirm(made, parentListed: listed != nil)
        _ = order.admits(order.begin(), of: folder)
        guard var rows = listed, !rows.contains(where: { $0.ref == made.ref }) else { return nil }
        rows.append(made)
        return rows
    }

    /* It left (moved or trashed from here): never merged back. */
    public mutating func left(_ ids: Set<String>) {
        guard !held.isEmpty else { return }
        held.removeAll { ids.contains($0.id) }
    }

    public func row(_ id: String) -> Opened? { held.first { $0.id == id } }

    public func rows(in parentId: String) -> [Opened] { held.filter { $0.node.parentId == parentId } }

    /* The parent's listing as it lands, with what was made here and isn't in it yet; those are then let go of. */
    public mutating func merge(_ items: [Opened], in parentId: String) -> [Opened] {
        let mine = rows(in: parentId)
        guard !mine.isEmpty else { return items }
        held.removeAll { $0.node.parentId == parentId }
        let listed = Set(items.map(\.ref))
        return items + mine.filter { !listed.contains($0.ref) }
    }

    /* A family cleared: what was made in its folders goes. */
    public mutating func clear(workspaces: Set<String>) {
        held.removeAll { workspaces.contains($0.node.workspaceId.lowercased()) }
    }

    public mutating func reset() { held = [] }
}

/* What a finished transfer changed on screen: an upload, its own folder; a keep, every list (its kept mark). */
public enum Landing: Sendable {
    case upload(QueuedUpload, opened: Bool)
    case keep

    /*
     * The folders to list again, of those listed and those whose first listing is under way (it may have read the folder
     * before the file landed): never every folder for one file.
     */
    public func folders(listed: some Collection<String>, loading: some Collection<String>) -> [String] {
        switch self {
        case .upload(let upload, _):
            guard let folderId = upload.folderId else { return [] }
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
