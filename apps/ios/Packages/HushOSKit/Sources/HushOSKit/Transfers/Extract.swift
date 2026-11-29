import Foundation
import HushOSCore

/*
 * Extract (docs/file-tools-design.md, feature (d)), as the web does it: a zip into a new folder
 * beside it, named after it ("Photos.zip" is "Photos", the next free name there), its tree made
 * inside. The plan is the core's (`ZipArchiveSession.extractionPlan`: the caps, the one path
 * function, names in a folder, what is left out), held to the web's by the shared fixtures. Every
 * cap is checked, and the room for every file declared, before anything is made; then the folders,
 * then each file inflated whole (`extractFile`, its size, CRC or AES code checked to its end),
 * charged to the process's budget (at most 512 MB waiting for upload) and saved into its folder.
 * The reading is one tool run (ToolRuns). Any failure, Stop, a 402 or a sign-out cancels the save
 * run, which deletes the new folder with everything in it: all or nothing.
 */
public enum Extract {
    /* This phone's caps: an entry at most a sixteenth of its memory, the card past a quarter (the core's extractLimits). */
    public static let limits = extractLimits(memoryBytes: ProcessInfo.processInfo.physicalMemory)

    private static let types: Set<String> = ["application/zip", "application/x-zip-compressed"]

    /* A zip, by its recorded type or its name: as the web's isExtractable. tar joins with (g). */
    public static func takes(_ item: Opened) -> Bool {
        guard !item.isFolder else { return false }
        if let mime = item.metadata.mime?.lowercased(), types.contains(mime) { return true }
        return (item.name as NSString).pathExtension.lowercased() == "zip"
    }

    /* The new folder's name: the archive's without its extension. */
    public static func folderName(for archive: String) -> String {
        let lower = archive.lowercased()
        for suffix in [".tar.gz", ".tgz", ".tar", ".zip"] where lower.hasSuffix(suffix) && lower.count > suffix.count {
            let stripped = String(archive.dropLast(suffix.count))
            if !stripped.trimmingCharacters(in: .whitespaces).isEmpty { return stripped }
        }
        return archive
    }

    private static let damaged = "This archive is damaged, or isn’t something HushOS can read."
    private static let onComputer = "Download it to extract it on your computer."

    /* The words for a refusal, as the web's extractRefusals (lib/extract/words.ts); Android's ExtractWords says the same. */
    public static func words(_ code: String) -> String {
        switch code {
        case "too-many-entries": "This archive has more than 10,000 items, too many to extract here. \(onComputer)"
        case "entry-too-large":
            "An item in this archive is larger than \(ByteCountFormatter.string(fromByteCount: Int64(limits.entryBytes), countStyle: .binary)), too large to extract here. \(onComputer)"
        case "too-large": "This archive expands to more than 4 GB, too much to extract here. \(onComputer)"
        case "ratio": "An item in this archive expands far more than ordinary files do, which is how some zip bombs work. HushOS won’t extract it."
        case "method": "This archive uses a kind of compression HushOS can’t open. \(onComputer)"
        case "encryption": "This archive uses a kind of encryption HushOS can’t open. \(onComputer)"
        case "too-many-folders": "This archive makes more than 10,000 folders, too many to extract here. \(onComputer)"
        case "empty": "Nothing in this archive can be extracted."
        case "password": "This archive needs its password."
        case "wrong-password": "That password doesn’t open this archive."
        case "password-unproven": "An item didn’t open with that password. It may be wrong: try again."
        case "too-deep-here": "This folder is too deep to extract this archive into. Extract it into a folder nearer the top."
        case "directory-too-large": "This archive’s list of contents is too large to open here. Download it to open it on your computer."
        case "encrypted-directory": "This archive’s list of contents is encrypted. HushOS can’t open it."
        case "split": "This is one part of an archive split into several. HushOS can’t open it."
        case "overlap": "This archive’s items overlap each other, which is how some zip bombs work. HushOS won’t open it."
        default: damaged
        }
    }

    private static func reason(_ code: String) -> String {
        switch code {
        case "link": "a link"
        case "special": "a special file"
        case "too-deep": "too deep"
        default: "outside the folder"
        }
    }

    /* What a run left out: up to three named, with why, and how many more (the web's leftWords). */
    public static func leftWords(_ left: [ExtractLeft]) -> String {
        guard !left.isEmpty else { return "" }
        let named = left.prefix(3).map { "“\($0.path)” (\(reason($0.reason)))" }
        let more = left.count - named.count
        let list = more > 0
            ? "\(named.joined(separator: ", ")) and \(more) more"
            : named.count > 1 ? "\(named.dropLast().joined(separator: ", ")) and \(named.last!)" : named[0]
        return "Left out: \(list)."
    }

    /* Whether the plan fits under a destination `depth` deep: Drive holds 64 levels, the new folder among them. */
    public static func fits(destinationDepth: Int, depth: UInt32) -> Bool {
        destinationDepth + 1 + Int(depth) <= Int(limits.driveDepth)
    }

    public enum Password: Sendable, Equatable { case none, needed, ok, wrong }

    /* What the sheet shows before anything is made. */
    public struct Inspection: Sendable, Equatable {
        public let files: Int
        public let folders: Int
        public let total: UInt64
        public let depth: UInt32
        public let left: Int
        public let password: Password
    }

    /* The refusal a run met, kept apart from ToolRuns, which turns a work's errors into ToolFailed. */
    final class Kept: @unchecked Sendable {
        private let lock = NSLock()
        private var refusal: ExtractRefused?
        private var session: Error?
        var refused: ExtractRefused? { lock.withLock { refusal } }
        var sessionRefusal: Error? { lock.withLock { session } }
        func refuse(_ code: String) { lock.withLock { if refusal == nil { refusal = ExtractRefused(words(code)) } } }
        func ended(_ error: Error?) { if let error { lock.withLock { if session == nil { session = error } } } }
    }

    /* `work` on the run's thread with the archive's source under its control; a core refusal kept by its code. */
    static func reading<T>(_ control: RunControl, kept: Kept, _ work: () throws -> T) throws -> T {
        let (result, refused) = underArchiveControl(control, work)
        kept.ended(refused)
        if case .failure(ArchiveError.Refused(let code)) = result { kept.refuse(code) }
        return try result.get()
    }

    /* The archive's version, read as the archive viewer reads it: the store's ranges under whichever run is reading. */
    static func source(_ vault: Vault, _ archive: Opened) async throws -> (ArchiveSource, Content) {
        let opened = try await vault.openVersion(archive)
        return (OpenArchive.archiveSource(api: vault.api, versionId: opened.versionId, workspaceId: archive.node.workspaceId), opened.content)
    }

    static func thrown(_ error: Error, _ kept: Kept) -> Error {
        kept.sessionRefusal ?? kept.refused ?? error
    }

    /* The sheet's look: what the archive holds, and whether `password` opens it; throws ExtractRefused for a refusal. */
    public static func inspect(vault: Vault, archive: Opened, password: String?) async throws -> Inspection {
        try await vault.holdForCopy(archive)
        let (source, content) = try await source(vault, archive)
        let kept = Kept()
        let entryBytes = limits.entryBytes
        do {
            return try await ToolRuns.shared.run("Reading \(archive.name)") { control in
                try reading(control, kept: kept) {
                    let session = try ZipArchiveSession.open(source: source, content: content, control: control)
                    defer { session.closeArchive() }
                    let plan = try session.extractionPlan(entryBytes: entryBytes)
                    var said = Password.none
                    if plan.locked {
                        if let password, !password.isEmpty {
                            said = try session.unlock(password: password, index: nil, control: control) ? .ok : .wrong
                        } else {
                            said = .needed
                        }
                    }
                    return Inspection(files: plan.files.count, folders: plan.folders.count, total: plan.total, depth: plan.depth,
                                      left: plan.left.count, password: said)
                }
            }
        } catch {
            throw thrown(error, kept)
        }
    }

    public enum Progress: Sendable, Equatable {
        case folders(done: Int, of: Int)
        case files(done: Int, of: Int)
        case saving
    }

    public struct Extracted: Sendable {
        public let folder: Opened
        public let left: [ExtractLeft]
    }

    /* What the run's thread and the save path share: the folders made, the uploads in flight, the first failure. */
    final class Saving: @unchecked Sendable {
        private let lock = NSLock()
        private var made: [Opened] = []
        private var tasks: [Task<Void, Never>] = []
        private var first: Error?
        private var done = 0
        var folders: [Opened] { lock.withLock { made } }
        var failure: Error? { lock.withLock { first } }
        func set(folders: [Opened]) { lock.withLock { made = folders } }
        func add(_ task: Task<Void, Never>) { lock.withLock { tasks.append(task) } }
        func fail(_ error: Error) { lock.withLock { if first == nil { first = error } } }
        func landed() -> Int { lock.withLock { done += 1; return done } }
        func all() -> [Task<Void, Never>] { lock.withLock { tasks } }
    }

    /*
     * Extracts `archive` into a new folder in `folder` (the folder it is in), with `password` when a
     * file needs one. Throws SaveRefused (nothing was started: read-only, no room), ExtractRefused,
     * ToolCancelled, ToolFailed or SaveRunStopped; whatever was made is gone by then.
     */
    public static func run(vault: Vault, archive: Opened, folder: Opened, password: String?,
                           progress: @escaping @Sendable (Progress) -> Void = { _ in }) async throws -> Extracted {
        guard archive.node.parentId == folder.id, archive.node.workspaceId == folder.node.workspaceId else {
            throw ExtractRefused(toolFailedMessage())
        }
        try await vault.holdForCopy(archive)
        let destinationDepth = try await vault.listChildren(of: folder.id, in: folder.node.workspaceId).ancestors.count
        let sources = try await vault.copySources(of: archive)
        let (source, content) = try await source(vault, archive)
        let kept = Kept()
        let saving = Saving()
        let entryBytes = limits.entryBytes
        let name = folderName(for: archive.name)
        let holder = RunHolder()
        let job = Task<Extracted, Error> {
            let left = try await ToolRuns.shared.run("Extracting \(archive.name)") { control in
                try reading(control, kept: kept) { () -> [ExtractLeft] in
                    let session = try ZipArchiveSession.open(source: source, content: content, control: control)
                    defer { session.closeArchive() }
                    let plan = try session.extractionPlan(entryBytes: entryBytes)
                    if plan.locked {
                        guard let password, !password.isEmpty else { kept.refuse("password"); throw ExtractRefused(words("password")) }
                        guard try session.unlock(password: password, index: nil, control: control) else {
                            kept.refuse("wrong-password")
                            throw ExtractRefused(words("wrong-password"))
                        }
                    }
                    guard fits(destinationDepth: destinationDepth, depth: plan.depth) else {
                        kept.refuse("too-deep-here")
                        throw ExtractRefused(words("too-deep-here"))
                    }
                    // The room, the record and the whole tree, before the first file is inflated.
                    try waiting(control) {
                        let run = try await SaveRun.start(writer: vault, targets: [folder],
                                                          results: plan.files.map { .known(size: $0.size, thumbnail: false) })
                        holder.set(run)
                        var made = [try await run.folder(name, in: folder, sources: sources)]
                        for (index, each) in plan.folders.enumerated() {
                            made.append(try await run.folder(each.name, in: made[Int(each.parent)], sources: sources))
                            progress(.folders(done: index + 1, of: plan.folders.count))
                        }
                        saving.set(folders: made)
                    }
                    guard let run = holder.run else { throw ToolCancelled() }
                    let folders = saving.folders
                    for file in plan.files {
                        if let failure = saving.failure { throw failure }
                        let bytes = try session.extractFile(index: file.index, entryBytes: entryBytes, control: control)
                        let lease = ImagesPdf.Lease()
                        // Waits while the process holds 512 MB of results not yet uploaded.
                        lease.take(UInt64(bytes.count), try ToolRuns.budget.produce(bytes: UInt64(bytes.count), control: control))
                        let into = folders[Int(file.folder)]
                        let count = plan.files.count
                        saving.add(Task {
                            defer { lease.release() }
                            do {
                                _ = try await run.file(bytes, name: file.name, mime: nil, sources: sources, in: into)
                                progress(.files(done: saving.landed(), of: count))
                            } catch {
                                saving.fail(error)
                            }
                        })
                    }
                    return plan.left
                }
            }
            for task in saving.all() { await task.value }
            if let failure = saving.failure { throw failure }
            guard let run = holder.run else { throw ToolCancelled() }
            progress(.saving)
            try Task.checkCancellation()
            _ = await TextSave.end(run)
            return Extracted(folder: saving.folders[0], left: left)
        }
        do {
            return try await withTaskCancellationHandler { try await job.value } onCancel: { job.cancel() }
        } catch {
            job.cancel()
            for task in saving.all() { task.cancel(); await task.value }
            if let run = holder.run {
                let stopped = await run.cancel()
                if error is ToolCancelled || error is CancellationError { throw stopped }
                if let refusal = kept.sessionRefusal { throw refusal }
                if error is SaveRefused || error is SaveRunStopped { throw error }
                // What could not be removed is said with the failure.
                if stopped.cleanup == .left { throw ExtractRefused("\(message(of: kept.refused ?? error)) \(stopped.message)") }
            }
            throw thrown(error, kept)
        }
    }

    static func message(of error: Error) -> String {
        (error as? ToolFailed)?.message ?? (error as? WordedError)?.errorDescription ?? ErrorWords.say(error) ?? toolFailedMessage()
    }

    /* The save run once it has started, for the clean-up wherever the run stops. */
    final class RunHolder: @unchecked Sendable {
        private let lock = NSLock()
        private var held: SaveRun?
        var run: SaveRun? { lock.withLock { held } }
        func set(_ run: SaveRun) { lock.withLock { held = run } }
    }

    /*
     * An async step the run's thread waits for (the save path making folders), the watchdog told it
     * is waiting by a word of progress twice a second: a wait on the save path is no stall. Ends, failing,
     * when the run does.
     */
    static func waiting(_ control: RunControl, _ step: @escaping @Sendable () async throws -> Void) throws {
        let done = DispatchSemaphore(value: 0)
        let box = ImagesPdf.Box<Result<Void, Error>>()
        let task = Task {
            let result: Result<Void, Error>
            do { try await step(); result = .success(()) } catch { result = .failure(error) }
            box.set(result)
            done.signal()
        }
        while done.wait(timeout: .now() + .milliseconds(500)) == .timedOut {
            do { try control.progress() } catch {
                task.cancel()
                done.wait()
                throw error
            }
        }
        try box.value!.get()
    }
}

/* Why Extract stopped before anything was made, or what it found while inflating, in the person's words. */
public struct ExtractRefused: Error, Equatable, WordedError {
    public let message: String
    public init(_ message: String) { self.message = message }
    public var errorDescription: String? { message }
}
