import Foundation
import HushOSCore

/*
 * Compress (docs/file-tools-design.md, feature (f)), as the web does it: a selection of files and
 * folders into one zip in the folder they are in, "<name>.zip" for one item, else the folder's
 * name ("HushOS files.zip" at the top), the next free name there. The plan and the zip are the
 * core's (`compressPlan`, `ZipComposer`), held to the web's by e2e/fixtures/archives/compress.json:
 * every folder walked first (a directory entry each, empty ones kept), the caps counted as it goes;
 * then, in one tool run, every file read once for its CRC and packed size, the zip's exact length
 * worked out, one upload begun at that length, and the zip streamed into it through an EntryStream
 * as each file is read again and packed again (or taken from what the core kept). The save run is
 * started first, room asked for the zip at its most; a Stop, a refusal, a 402 or a sign-out cancels
 * it, which aborts the upload or removes the zip: all or nothing.
 */
public enum Compress {
    public static let limits = compressLimits()
    /* What the zip's stream holds at most while it uploads, charged to the budget: the stream's 8 MiB, the chunk being sealed and its copy. */
    static let streamBytes: UInt64 = 24 << 20

    /* Offered on any selection not in the Trash; where it may be saved is the caller's (`mayEdit`). */
    public static func takes(_ items: [Opened]) -> Bool {
        !items.isEmpty && items.allSatisfy { $0.node.trashedAt == nil }
    }

    /* The zip's name before the next free number: the core's, as the web's compressZipName. */
    public static func zipName(for items: [Opened], in folder: Opened) -> String {
        compressZipName(items: items.map(\.name), folder: folder.node.parentId == nil ? nil : folder.name)
    }

    private static let onComputer = "Download them to make a zip on your computer."
    public static let mixedFolders = "These items are in different folders. Compress from one folder at a time."

    /* The words for a refusal, as the web's compressRefusals (lib/compress/words.ts); Android's say the same. */
    public static func words(_ code: String) -> String {
        switch code {
        case "empty": "There’s nothing here to compress."
        case "too-many-files": "These items hold more than 10,000 files, too many to compress here. \(onComputer)"
        case "too-many-folders": "These items hold more than 10,000 folders, too many to compress here. \(onComputer)"
        case "too-many-items": "These items hold more than 10,000 files and folders, too many to compress here. \(onComputer)"
        case "too-large": "These items come to more than 1 GB, too much to compress here. \(onComputer)"
        case "directory-too-large": "These items’ names are too long together to fit in a zip HushOS can open. Choose fewer items."
        default: toolFailedMessage()
        }
    }

    public static func unreadable(_ name: String) -> String { "“\(name)” can’t be read here, so it can’t go into a zip." }
    /* A listing that files a row under another folder or drive, or answers for another folder: nothing of it goes into a zip. */
    public static let listingMismatch = "HushOS was sent a list of a folder that doesn’t match it, so no zip was made. Try again."

    /* The selection as walked: the plan, each item's node (by the plan's item), and what the zip is made from. */
    public struct Walked: Sendable {
        public let plan: CompressPlan
        let nodes: [Opened]
        let top: [Opened]
        let sources: [SaveSource]
    }

    /* A folder a level of the walk lists, and its item. */
    private struct Pending {
        let item: UInt32
        let node: Opened
    }

    /*
     * Walks the selection a level at a time and each folder a page at a time, each item after its folder, every row
     * opened here (one that didn't, has no content or no size, or whose bytes the store lost, refuses the run by its
     * name), the caps counted page by page: a selection past them stops at the page that passes them, and a closed sheet
     * (the task cancelled) stops it between pages. Throws CompressRefused or CancellationError.
     */
    public static func walk(vault: Vault, items selected: [Opened]) async throws -> Walked {
        var items: [CompressItem] = []
        var nodes: [Opened] = []
        var files: UInt64 = 0, folders: UInt64 = 0, total: UInt64 = 0
        func add(_ node: Opened, parent: UInt32?) throws -> UInt32 {
            if node.isFolder {
                folders += 1
                if folders > limits.folders { throw CompressRefused(words("too-many-folders")) }
            } else {
                guard let version = node.node.currentVersion, version.objectStatus != "missing", let size = node.size else {
                    throw CompressRefused(unreadable(node.name))
                }
                files += 1
                if files > limits.files { throw CompressRefused(words("too-many-files")) }
                total += size
                if total > limits.inputBytes { throw CompressRefused(words("too-large")) }
            }
            if files + folders > limits.items { throw CompressRefused(words("too-many-items")) }
            let modified = parseDate(node.metadata.modified ?? node.node.updatedAt)
            items.append(CompressItem(
                parent: parent, name: node.name, folder: node.isFolder, size: node.isFolder ? 0 : node.size ?? 0,
                modifiedMillis: modified.map { Int64(($0.timeIntervalSince1970 * 1000).rounded(.down)) },
                offsetSeconds: Int32(modified.map { TimeZone.current.secondsFromGMT(for: $0) } ?? 0)))
            nodes.append(node)
            return UInt32(items.count - 1)
        }
        for node in selected { try await vault.holdForCopy(node) }
        let trusted = try await vault.copySigners()
        // Folders a level at a time.
        var level: [Pending] = []
        for node in selected {
            let item = try add(node, parent: nil)
            if node.isFolder { level.append(Pending(item: item, node: node)) }
        }
        // Each folder's children, by item, to build `within` bottom up once the walk is done.
        var children: [UInt32: [UInt32]] = [:]
        while !level.isEmpty {
            var next: [Pending] = []
            for folder in level {
                var after: String? = nil
                repeat {
                    try Task.checkCancellation()
                    let page = try await vault.compressPage(of: folder.node, after: after)
                    for child in page.members {
                        let item = try add(child, parent: folder.item)
                        children[folder.item, default: []].append(item)
                        if child.isFolder { next.append(Pending(item: item, node: child)) }
                    }
                    after = page.next
                } while after != nil
            }
            level = next
        }
        // Sources bottom up: every item after its folder, so the last first.
        var built: [UInt32: SaveSource] = [:]
        for index in stride(from: items.count - 1, through: 0, by: -1) {
            try Task.checkCancellation()
            let node = nodes[index]
            let within = (children[UInt32(index)] ?? []).compactMap { built[$0] }
            built[UInt32(index)] = try await vault.compressSource(of: node, within: within, trusted: trusted)
        }
        let top = items.enumerated().filter { $0.element.parent == nil }.map { nodes[$0.offset] }
        let sources = items.enumerated().filter { $0.element.parent == nil }.compactMap { built[UInt32($0.offset)] }
        do {
            return Walked(plan: try compressPlan(items: items), nodes: nodes, top: top, sources: sources)
        } catch ArchiveError.Refused(let code) {
            throw CompressRefused(words(code))
        }
    }

    /*
     * What a listed row puts in the zip. First the listing's own word: a row it files under another folder or drive is
     * refused (`listingMismatch`), never archived, whatever this vault holds for it. Then the row this vault holds:
     * - held from a newer listing (Vault.children's rule): kept only while it is still in this folder, not trashed; one
     *   moved away or trashed since is left out, as the folder shows it;
     * - otherwise it must be the listed row itself. A held row older than the listing's, one tied on every ordering
     *   counter but different (a received share's rows carry no change order, and restoring a version moves neither its
     *   key epoch nor its metadata version), or none, means the listed one didn't open here: the zip would hold other
     *   bytes than the folder does now, or miss the file, so the run is refused.
     */
    static func member(listed row: NodeView, held: Opened?, in folder: Opened) throws -> Opened? {
        let workspace = folder.node.workspaceId.lowercased()
        guard row.workspaceId.lowercased() == workspace, row.parentId?.lowercased() == folder.id.lowercased() else {
            throw CompressRefused(listingMismatch)
        }
        if row.trashedAt != nil { return nil }
        let unreadable = CompressRefused("An item in “\(folder.name)” can’t be read here, so it can’t go into a zip.")
        guard let held else { throw unreadable }
        if row.isOlder(than: held.node) {
            let here = held.node.workspaceId.lowercased() == workspace && held.node.parentId?.lowercased() == folder.id.lowercased()
            return here && held.node.trashedAt == nil ? held : nil
        }
        guard held.node == row else { throw unreadable }
        return held
    }

    /*
     * What a stopped run says: a 401 under a read, the cancel's clean-up, the upload's own refusal (no room, read-only, its
     * stop: a quota refusal never turned into "couldn't be processed" by the stream it failed), the core's refusal, else
     * the error itself.
     */
    static func said(_ error: Error, session: Error?, upload: Error?, core: String?, stopped: SaveRunStopped, cancelled: Bool) -> Error {
        if let session { return session }
        if cancelled { return stopped }
        if error is SaveRefused || error is SaveRunStopped { return error }
        if let upload, upload is SaveRefused || upload is SaveRunStopped || endsSession(upload) { return upload }
        if let core {
            let words = words(core)
            return CompressRefused(stopped.cleanup.leavesSome ? "\(words) \(stopped.message)" : words)
        }
        return error
    }

    public enum Progress: Sendable, Equatable {
        case reading(done: Int, of: Int)
        case saving
    }

    /* The core's refusal a run met, kept apart from ToolRuns, which turns a work's errors into ToolFailed. */
    final class Kept: @unchecked Sendable {
        private let lock = NSLock()
        private var code: String?
        var refused: String? { lock.withLock { code } }
        func refuse(_ code: String) { lock.withLock { if self.code == nil { self.code = code } } }
    }

    /*
     * Compresses `walked` into `folder` (the folder its items are in) as `name`, the next free name there. Throws
     * SaveRefused (nothing was started: read-only, no room), CompressRefused, ToolCancelled, ToolFailed or
     * SaveRunStopped; whatever was made is gone by then.
     */
    public static func run(vault: Vault, walked: Walked, folder: Opened, name: String,
                           progress: @escaping @Sendable (Progress) -> Void = { _ in }) async throws -> Opened {
        guard walked.top.allSatisfy({ $0.node.parentId == folder.id && $0.node.workspaceId == folder.node.workspaceId }) else {
            throw CompressRefused(mixedFolders)
        }
        let run = try await SaveRun.start(writer: vault, targets: [folder], results: [.known(size: walked.plan.most, thumbnail: false)])
        let composer = ZipComposer(plan: walked.plan, keepBytes: limits.keepBytes)
        defer { composer.closeComposer() }
        let kept = Kept()
        let refusals = SessionRefusals()
        let saving = ImagesPdf.Box<Task<Opened, Error>>()
        // The upload's own failure, which a refused upload hands the composer only as a failed stream.
        let uploadFailure = ImagesPdf.Box<Error>()
        let plan = walked.plan, nodes = walked.nodes, sources = walked.sources
        do {
            let task = try await ToolRuns.shared.run("Compressing \(name)") { control -> Task<Opened, Error> in
                // A 401 asking for an object's address is kept as itself, for the session check.
                func reader(_ entry: CompressEntry) throws -> VersionReader {
                    try ImagesPdf.blocking {
                        do { return try await vault.toolReader(nodes[Int(entry.item)], control: control, refusals: refusals) } catch {
                            refusals.note(error)
                            throw error
                        }
                    }
                }
                do {
                    let files = plan.entries.filter { !$0.folder }.count
                    var done = 0
                    for (index, entry) in plan.entries.enumerated() where !entry.folder {
                        try composer.measure(index: UInt32(index), reader: try reader(entry), control: control)
                        done += 1
                        progress(.reading(done: done, of: files))
                    }
                    let length = try composer.length()
                    // Charged before the upload holds a byte: waits while the process holds 512 MB of results not yet uploaded.
                    let lease = ImagesPdf.Lease()
                    lease.take(streamBytes, try ToolRuns.budget.produce(bytes: streamBytes, control: control))
                    let stream = EntryStream(size: length, control: control)
                    let task = Task<Opened, Error> {
                        defer { lease.release() }
                        do {
                            return try await run.file(streaming: stream, name: name, mime: "application/zip", sources: .from(sources), in: folder)
                        } catch {
                            uploadFailure.set(error)
                            stream.fail(error)
                            throw error
                        }
                    }
                    saving.set(task)
                    progress(.saving)
                    do {
                        for (index, entry) in plan.entries.enumerated() {
                            let again = composer.needsReading(index: UInt32(index)) ? try reader(entry) : nil
                            try composer.write(index: UInt32(index), reader: again, sink: stream, control: control)
                        }
                        try composer.finish(sink: stream, control: control)
                        // Every byte written and every file checked: the last chunk may go.
                        stream.finish()
                    } catch {
                        // Nothing of it completes: its upload fails reading, and is aborted.
                        stream.abandon(error)
                        throw error
                    }
                    return task
                } catch ArchiveError.Refused(let code) {
                    kept.refuse(code)
                    throw ArchiveError.Refused(code: code)
                }
            }
            let saved = try await withTaskCancellationHandler { try await task.value } onCancel: { task.cancel() }
            try Task.checkCancellation()
            _ = await TextSave.end(run)
            return saved
        } catch {
            let cancelled = Task.isCancelled || error is ToolCancelled || error is CancellationError
            saving.value?.cancel()
            let stopped = await run.cancel()
            _ = await saving.value?.result
            throw said(error, session: refusals.refused, upload: uploadFailure.value, core: kept.refused, stopped: stopped, cancelled: cancelled)
        }
    }
}

extension Vault {
    /* A folder's children for Compress: every row listed, each opened here, or the run is refused (one that didn't open has no name to say). */
    /*
     * One page of a folder's listing from the server (never the catalogue, which may be behind it), opened, with what of
     * it goes into a zip (Compress.member), and the cursor of the next page. A page that answers for another folder or
     * drive is refused before anything of it is opened.
     */
    func compressPage(of folder: Opened, after: String?) async throws -> (members: [Opened], next: String?) {
        let page = try await api.children(of: folder.id, workspaceId: folder.node.workspaceId, after: after)
        if let afterListingPage { await afterListingPage() }
        guard page.folder.id.lowercased() == folder.id.lowercased(),
              page.folder.workspaceId.lowercased() == folder.node.workspaceId.lowercased() else {
            throw CompressRefused(Compress.listingMismatch)
        }
        // Every row checked against the folder before any is opened: a forged row's key never reaches this vault.
        let stray = page.children.contains {
            $0.workspaceId.lowercased() != folder.node.workspaceId.lowercased() || $0.parentId?.lowercased() != folder.id.lowercased()
        }
        if stray { throw CompressRefused(Compress.listingMismatch) }
        try openChain(page)
        remember(page)
        let members = try page.children.compactMap { row in try Compress.member(listed: row, held: opened[row.ref], in: folder) }
        return (members, page.nextCursor)
    }

    /* What the zip is made from, as Save a copy's sources are: a file's two records, a folder's name record and everything inside it. */
    func compressSource(of item: Opened, within: [SaveSource], trusted: TrustedSigners) async throws -> SaveSource {
        let family = isFamilyWorkspace(item.node.workspaceId)
        let metadata = family
            ? try await familyPrior(FamilySync.metadataRecord(of: item.node), in: item.node.workspaceId, copying: true)
            : trusted.metadata(of: item.node)
        if item.isFolder { return .folder(metadata: metadata, fromLink: false, within: within) }
        guard let version = item.node.currentVersion else { throw CompressRefused(Compress.unreadable(item.name)) }
        let current = family
            ? try await familyPrior(FamilySync.versionRecord(version, of: item.node), in: item.node.workspaceId, copying: true)
            : trusted.version(version, of: item.node)
        return .file(metadata: metadata, version: current, fromLink: false)
    }
}

/* Why Compress stopped before anything was made, or what it found, in the person's words. */
public struct CompressRefused: Error, Equatable, WordedError {
    public let message: String
    public init(_ message: String) { self.message = message }
    public var errorDescription: String? { message }
}
