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
 * The folder's id is minted on this device before it is sent (`create` is handed `minted` to tell it). A listing the screen
 * accepted that holds that node before the answer comes (one read after the server took it) draws it, so the pending row
 * is no longer drawn (`listing`), matched by id and never by name: as its real row, or as a row that doesn't open. The real
 * row stays until the answer: every listing still out then began before the answer, and one that lacks it (read before
 * the server took it, landing later) gets it back, unless the folder is known to have left (a listing elsewhere holds it,
 * a move or trash from here, or the vault says so: `left`, `settle`). A family's are let go of when it is cleared, and
 * all of them when the session changes.
 */
@MainActor
@Observable
public final class PendingFolders {
    /* What drew a pending folder before its answer came, in its place. */
    private enum Drawn {
        case row(Opened)
        case unreadable
        case gone
    }

    public private(set) var rows: [PendingRow] = []
    /* Each pending row's minted node id, told from the vault's actor before the creation is sent. */
    @ObservationIgnored private let minted = OSAllocatedUnfairLock<[String: String]>(initialState: [:])
    /* By pending row id: drawn by a listing instead, or known to have left its folder. */
    private var drawn: [String: Drawn] = [:]
    /* Each pending row's drive (a family folder's workspace), to let go of with its family. */
    @ObservationIgnored private var workspaces: [String: String] = [:]
    /* Real rows put back into a folder's listing and since known to have left it: taken off by `dropStale`. */
    @ObservationIgnored private var stale: [(folder: String, kept: Opened)] = []

    public init() {}

    /* What a folder draws as pending: none a listing draws instead, none known to have left. */
    public func rows(in folderId: String) -> [PendingRow] {
        rows.filter { $0.folderId.lowercased() == folderId.lowercased() && drawn[$0.id] == nil }
    }

    /* The node id minted for a pending row, once its creation is about to be sent. */
    public func node(of row: PendingRow) -> String? { minted.withLock { $0[row.id] } }

    /* Pending rows by their minted node: what a listing is looked through for. */
    private func byNode() -> [String: PendingRow] {
        guard !rows.isEmpty else { return [:] }
        let ids = minted.withLock { $0 }
        var index: [String: PendingRow] = [:]
        for row in rows { if let node = ids[row.id] { index[node.lowercased()] = row } }
        return index
    }

    /*
     * A listing of `folderId` the screen accepted (none begun since showed first), its rows and the ids of those that don't
     * open, as it is about to be drawn: a pending folder whose node it holds is drawn by it from now on (one held in another
     * folder has left this one), and a real row an earlier listing drew is put back into one that lacks it. Returns the
     * rows to draw. One pass over the listing, keeping only what matches.
     */
    public func listing(_ items: [Opened], unreadable: some Sequence<String> = [String](), in folderId: String) -> [Opened] {
        let index = byNode()
        guard !index.isEmpty else { return items }
        let folder = folderId.lowercased()
        var matched: Set<String> = []
        func found(_ row: PendingRow, as what: Drawn) {
            matched.insert(row.id)
            if case .gone = drawn[row.id] { return }
            guard row.folderId.lowercased() == folder else { return leave(row) }
            drawn[row.id] = what
        }
        for item in items { if let row = index[item.id.lowercased()] { found(row, as: .row(item)) } }
        for id in unreadable { if let row = index[id.lowercased()] { found(row, as: .unreadable) } }
        var shown = items
        for row in index.values where row.folderId.lowercased() == folder && !matched.contains(row.id) {
            switch drawn[row.id] {
            case .row(let real): shown.append(real)
            // Its row that doesn't open isn't in this listing: the pending row stands for it again.
            case .unreadable: drawn[row.id] = nil
            case .gone, nil: break
            }
        }
        return shown
    }

    /* It left (moved or trashed from here, or the vault says so): never put back. */
    public func left(_ ids: Set<String>) {
        let lowered = Set(ids.map { $0.lowercased() })
        for (node, row) in byNode() where lowered.contains(node) { leave(row) }
    }

    private func leave(_ row: PendingRow) {
        if case .row(let kept) = drawn[row.id] { stale.append((row.folderId, kept)) }
        drawn[row.id] = .gone
    }

    /* The real rows drawn in place of pending ones, for the vault to say where each stands now (`settle`). */
    public func awaiting() -> [Opened] {
        drawn.values.compactMap { state -> Opened? in
            guard case .row(let real) = state else { return nil }
            return real
        }
    }

    /* Where the vault says a real row drawn in a pending one's place stands: trashed, gone or in another folder, it left. */
    public func settle(_ node: NodeRef, standing: RowStanding) {
        for (id, state) in drawn {
            guard case .row(let real) = state, real.ref == node, let row = rows.first(where: { $0.id == id }) else { continue }
            switch standing {
            case .held, .removed: leave(row)
            case .live(let now): if now.node.parentId?.lowercased() != row.folderId.lowercased() { leave(row) }
            case .absent: break
            }
        }
    }

    /* Folders' rows with every real row put back and known to have left since taken off: only those that change. */
    public func dropStale(from folders: [String: [Opened]]) -> [String: [Opened]] {
        guard !stale.isEmpty else { return [:] }
        var changed: [String: [Opened]] = [:]
        for (folder, kept) in stale {
            guard let rows = changed[folder] ?? folders[folder] else { continue }
            // Only the copy kept here, or an older one: a newer row a listing drew since stands.
            let remaining = rows.filter { !($0.ref == kept.ref && !kept.node.isOlder(than: $0.node)) }
            if remaining.count != rows.count { changed[folder] = remaining }
        }
        stale = []
        return changed
    }

    /* A family cleared: its pending folders and what drew them go (`workspaces` lowercased). */
    public func clear(workspaces cleared: Set<String>) {
        let gone = Set(rows.filter { workspaces[$0.id].map(cleared.contains) == true }.map(\.id))
        for (id, state) in drawn {
            if case .row(let real) = state, cleared.contains(real.node.workspaceId.lowercased()) { drawn[id] = nil; stale.removeAll { $0.kept.ref == real.ref } }
        }
        guard !gone.isEmpty else { return }
        rows.removeAll { gone.contains($0.id) }
        for id in gone { drawn[id] = nil }
    }

    /* The session changed: nothing of the last one's is drawn. */
    public func reset() {
        rows = []
        drawn = [:]
        workspaces = [:]
        stale = []
        minted.withLock { $0 = [:] }
    }

    /* `workspace`: the drive `folderId` is in when it isn't the own one (a family folder's), so its family's clearing takes it. */
    public func create(named name: String, in folderId: String, workspace: String? = nil, filed: (Opened) -> Void,
                       _ create: (_ minted: @escaping @Sendable (String) -> Void) async throws -> Opened) async throws -> Opened {
        let row = PendingRow(id: "pending-folder-" + UUID().uuidString, folderId: folderId, name: name, kind: .folder)
        let mark = WriteMarks.begin(.createFolder)
        rows.append(row)
        if let workspace { workspaces[row.id] = workspace.lowercased() }
        WriteMarks.event(.rowAdded, mark)
        defer {
            rows.removeAll { $0.id == row.id }
            drawn[row.id] = nil
            workspaces[row.id] = nil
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
    /* By the node each was retired with: a Retry seals the file anew, for another, and is drawn again. */
    private var retired: [UUID: NodeRef?] = [:]
    private func isRetired(_ upload: QueuedUpload) -> Bool { retired[upload.id].map { $0 == upload.node } ?? false }
    /* Node ids looked up in listings: what a listing's retirement costs (linear: one per file waiting). */
    @ObservationIgnored private(set) var probes = 0

    /* The account whose drive this draws: nothing of another account's is kept or drawn. */
    public var account: AccountOwner?

    public init(account: AccountOwner? = nil) { self.account = account }

    /* The queue says it landed; `opened` false: its row didn't open in this process, so there is no row to wait for. */
    public func landed(_ upload: QueuedUpload, opened: Bool) {
        guard upload.drawn(for: account), !isRetired(upload) else { return }
        if !opened || upload.node == nil {
            retire(upload.id, node: upload.node)
            return
        }
        landings += 1
        landedUploads[upload.id] = (landedUploads[upload.id]?.order ?? landings, upload)
    }

    /* What may still be drawn: the queue's own files, then landed ones the queue has let go of. */
    private func waiting(_ queue: [QueuedUpload]) -> [QueuedUpload] {
        let queued = Set(queue.map(\.id))
        let gone = landedUploads.values.filter { !queued.contains($0.upload.id) && !isRetired($0.upload) && $0.upload.drawn(for: account) }
            .sorted { $0.order < $1.order }
        return queue.filter { $0.drawn(for: account) && !isRetired($0) } + gone.map(\.upload)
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
            if ids.contains(node.nodeId.lowercased()) { retire(upload.id, node: node) }
        }
        prune(queue)
    }

    /*
     * The files waiting with a node that may have landed, and the folder each is drawn in: what a store asks the vault about
     * (`settle`). One still being completed too: the server may have it with its answer lost, and another device has moved or
     * trashed it since. Not one still on its way, or failed: it has no row anywhere to stand.
     */
    public func awaiting(_ queue: [QueuedUpload]) -> [(id: UUID, folderId: String, node: NodeRef)] {
        waiting(queue).compactMap { upload in
            guard upload.stage == .done || upload.stage == .finishing, let folderId = upload.folderId, let node = upload.node else { return nil }
            return (upload.id, folderId, node)
        }
    }

    /*
     * Where the vault says its node stands now: trashed, gone, or live in another folder retires it; live in its own folder
     * or not held here says nothing (its folder's listing will).
     */
    public func settle(_ id: UUID, node: NodeRef, drawnIn folderId: String, standing: RowStanding) {
        switch standing {
        case .held, .removed: retire(id, node: node)
        case .live(let row): if row.node.parentId?.lowercased() != folderId.lowercased() { retire(id, node: node) }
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
        retired = [:]
    }

    private func retire(_ id: UUID, node: NodeRef?) {
        retired.updateValue(node, forKey: id)
        landedUploads[id] = nil
    }

    /* A retired id is kept only while the queue still holds its record (a done row lingers): nothing else could bring it back. */
    private func prune(_ queue: [QueuedUpload]) {
        guard retired.count > 64 else { return }
        let queued = Set(queue.map(\.id))
        retired = retired.filter { queued.contains($0.key) }
    }
}

/*
 * Landings told to the drive on screen: an upload's that comes while there is none (a background launch finishing it, or the
 * moments between a session's end and the next one's screens) is kept, and handed over with the rest when a drive listens,
 * once and all together, so however many landed ask for one look at the server.
 */
@MainActor
public final class LandingRelay {
    private var waiting: [Landing] = []
    /* The drive told, as long as it is there: one that went hears nothing, and is no reason to let a landing go. */
    private weak var drive: AnyObject?
    private var listener: (@MainActor ([Landing]) -> Void)?

    public init() {}

    public func land(_ landing: Landing) {
        if drive != nil, let listener { return listener([landing]) }
        // A keep before any drive is on screen changes nothing a first listing won't show.
        if case .upload = landing { waiting.append(landing) }
    }

    /* `drive` listens from now on, after the landings that came before it. */
    public func listen(for drive: AnyObject, _ listener: @escaping @MainActor ([Landing]) -> Void) {
        (self.drive, self.listener) = (drive, listener)
        guard !waiting.isEmpty else { return }
        let earlier = waiting
        waiting = []
        listener(earlier)
    }

    /* The account went from the phone: none of its files is named to the next one's drive. Whoever listens goes on. */
    public func clear() { waiting = [] }

    /* `drive` is off the screens, though something of its own may hold it a moment longer. */
    public func leave(_ drive: AnyObject) {
        if self.drive === drive { (self.drive, listener) = (nil, nil) }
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

    /* What is held, for the vault to say where each stands now (`settle`). */
    public var awaiting: [NodeRef] { held.map(\.ref) }

    /* Where the vault says it stands: trashed, gone or in another folder (moved from here, whatever asked, or elsewhere), it left. */
    public mutating func settle(_ node: NodeRef, standing: RowStanding) {
        held.removeAll { made in
            guard made.ref == node else { return false }
            switch standing {
            case .held, .removed: return true
            case .live(let now): return now.node.parentId?.lowercased() != made.node.parentId?.lowercased()
            case .absent: return false
            }
        }
    }

    public func row(_ id: String) -> Opened? { held.first { $0.id == id } }

    /*
     * What a search looks through: `pool`, what is listed on screen that it doesn't know yet (the catalogue hears of a new
     * folder at the next sync), and what is held, each once.
     */
    public func joined(to pool: [Opened], listed: some Sequence<Opened>, knows: (Opened) -> Bool) -> [Opened] {
        var seen: Set<NodeRef> = []
        return pool + (Array(listed) + held).filter { !knows($0) && seen.insert($0.ref).inserted }
    }

    /* `pool` with what is held: a search finds a new folder before any listing has it. */
    public func joined(to pool: [Opened]) -> [Opened] {
        guard !held.isEmpty else { return pool }
        let known = Set(pool.map(\.ref))
        return pool + held.filter { !known.contains($0.ref) }
    }

    public func rows(in parentId: String) -> [Opened] { held.filter { $0.node.parentId == parentId } }

    /*
     * The parent's listing as it lands, with what was made here and isn't in it yet; those are then let go of. One that left
     * the folder by the time the listing was read (`standings`) isn't merged: it is drawn where it went.
     */
    public mutating func merge(_ items: [Opened], in parentId: String, standings: [NodeRef: RowStanding]) -> [Opened] {
        for (node, standing) in standings { settle(node, standing: standing) }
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
     * before the file landed): never every folder for one file, and each once however many landed in it.
     */
    public static func folders(of landings: [Landing], listed: some Collection<String>, loading: some Collection<String>) -> [String] {
        var seen: Set<String> = []
        return landings.flatMap { $0.folders(listed: listed, loading: loading) }.filter { seen.insert($0).inserted }
    }

    func folders(listed: some Collection<String>, loading: some Collection<String>) -> [String] {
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
