import Foundation
import HushOSCore

/*
 * Extract (docs/file-tools-design.md, feature (d)), as the web does it: a zip into a new folder
 * beside it, named after it ("Photos.zip" is "Photos", the next free name there), its tree made
 * inside. The plan is the core's (`ZipArchiveSession.extractionPlan`: the caps, the one path
 * function, names in a folder, what is left out), held to the web's by the shared fixtures. Every
 * cap is checked, and the room for every file declared, before anything is made; then the folders,
 * then each file: inflated whole when it is small enough to hold (`extractFile`, its size, CRC or
 * AES code checked to its end), else streamed into its upload a MiB at a time as it is inflated
 * (`extractFileTo` into an EntryStream, its last bytes handed over only once it checked out); each
 * charged to the process's budget for what it holds (at most 512 MB waiting for upload) and saved
 * into its folder.
 * The reading is one tool run (ToolRuns). Any failure, Stop, a 402 or a sign-out cancels the save
 * run, which deletes the new folder with everything in it: all or nothing.
 */
public enum Extract {
    /* This phone's caps: an entry held whole up to a sixteenth of its memory, the card past a quarter (the core's extractLimits). */
    public static let limits = extractLimits(memoryBytes: ProcessInfo.processInfo.physicalMemory)
    /*
     * What a streamed file holds at most while it uploads, charged to the budget for it: the stream's 8 MiB between the
     * core and the upload, the chunk being sealed and its sealed copy kept for a resend.
     */
    static let streamBytes: UInt64 = 24 << 20

    /* A zip, a tar or a tar.gz, by its recorded type or its name: as the web's isExtractable. */
    public static func takes(_ item: Opened) -> Bool {
        guard !item.isFolder else { return false }
        return ArchiveEntries.handles(name: item.name, mime: item.metadata.mime)
    }

    /* The new folder's name: the archive's without its extension. */
    public static func folderName(for archive: String) -> String {
        let lower = archive.lowercased()
        for suffix in [".tar.gz", ".tgz", ".tar", ".zip"] where lower.hasSuffix(suffix) && lower.count > suffix.count {
            let stripped = String(archive.dropLast(suffix.count))
            // Nothing left, or only "." or "..", which no folder may be named: the archive's own name.
            if !stripped.trimmingCharacters(in: .whitespaces).isEmpty, stripped != ".", stripped != ".." { return stripped }
        }
        return archive
    }

    private static let damaged = "This archive is damaged, or isn’t something HushOS can read."
    private static let onComputer = "Download it to extract it on your computer."

    /* The words for a refusal, as the web's extractRefusals (lib/extract/words.ts); Android's ExtractWords says the same. */
    public static func words(_ code: String) -> String {
        switch code {
        case "too-many-entries": "This archive has more than 10,000 items, too many to extract here. \(onComputer)"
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
        private var saveError: Error?
        /* The save path's own refusal (no room, read-only) or stop, said as itself after the clean-up, never as ToolFailed. */
        var saved: Error? { lock.withLock { saveError } }
        func refuse(_ code: String) { lock.withLock { if refusal == nil { refusal = ExtractRefused(words(code)) } } }
        func ended(_ error: Error?) { if let error { lock.withLock { if session == nil { session = error } } } }
        func save(_ error: Error) {
            guard error is SaveRefused || error is SaveRunStopped || error is ArchiveFailure else { return }
            lock.withLock { if saveError == nil { saveError = error } }
        }
    }

    /*
     * `work` on the run's thread over `open`'s session, under the run's `control` (OpenArchive.onRun): its reads under
     * the run, its close by a family's forget or proof ending the run, the family's words once it no longer stands.
     * A core refusal is kept by its code, the family's words and a 401 as themselves.
     */
    static func reading<T>(_ open: OpenArchive, _ control: RunControl, kept: Kept, _ work: (ZipArchiveSession) throws -> T) throws -> T {
        do {
            return try open.onRun(control, work)
        } catch ArchiveError.Refused(let code) {
            kept.refuse(code)
            throw ArchiveError.Refused(code: code)
        } catch {
            if endsSession(error) { kept.ended(error) } else { kept.save(error) }
            throw error
        }
    }

    static func thrown(_ error: Error, _ kept: Kept) -> Error {
        kept.sessionRefusal ?? kept.saved ?? kept.refused ?? error
    }

    /* The sheet's look: what the archive holds, and whether `password` opens it; throws ExtractRefused for a refusal. */
    public static func inspect(vault: Vault, archive: Opened, password: String?) async throws -> Inspection {
        // The archive's gate is taken before its key, and it is registered (OpenArchive.open): a family's forget or
        // proof closes it, and with it this look.
        // Extract is the decision to read all of it: no large-file card (the viewer's), as on the web and Android.
        // The row read is still the resolved one, its format chosen from it (OpenArchive.reader).
        let open = try await OpenArchive.open(archive, vault: vault, allowLarge: true)
        defer { open.close() }
        let kept = Kept()
        do {
            let look = try await ToolRuns.shared.run("Reading \(archive.name)") { control in
                try reading(open, control, kept: kept) { session in
                    let plan = try session.extractionPlan()
                    var said = Password.none
                    if plan.locked {
                        if let password, !password.isEmpty {
                            said = try session.unlock(password: password, index: plan.lockedIndex, control: control) ? .ok : .wrong
                        } else {
                            said = .needed
                        }
                    }
                    return Inspection(files: plan.files.count, folders: plan.folders.count, total: plan.total, depth: plan.depth,
                                      left: plan.left.count, password: said)
                }
            }
            try open.stands()
            return look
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

        /* At most this many uploads at once, however small the files: thousands of tiny ones never all start. */
        static let uploadsAtOnce = 4
        /* A count under a condition, not a semaphore: one dropped with slots still taken (a run that failed) never traps. */
        private let gate = NSCondition()
        private var active = 0
        /* A free upload slot, waited for on the run's thread (the watchdog told it waits); fails when the run ends. */
        func slot(_ control: RunControl) throws {
            gate.lock()
            defer { gate.unlock() }
            while active >= Saving.uploadsAtOnce {
                _ = gate.wait(until: Date().addingTimeInterval(0.5))
                try control.progress()
            }
            active += 1
        }
        func freeSlot() {
            gate.lock()
            active -= 1
            gate.signal()
            gate.unlock()
        }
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
        // The archive's gate is taken before its key, and it is registered (OpenArchive.open): a family's forget or
        // proof closes it, ends the run, and what the run made is removed.
        // Extract is the decision to read all of it: no large-file card (the viewer's), as on the web and Android.
        // The row read is still the resolved one, its format chosen from it (OpenArchive.reader).
        let open = try await OpenArchive.open(archive, vault: vault, allowLarge: true)
        defer { open.close() }
        let kept = Kept()
        let saving = Saving()
        let holdBytes = limits.holdBytes
        let name = folderName(for: archive.name)
        let holder = RunHolder()
        let job = Task<Extracted, Error> {
            let left = try await ToolRuns.shared.run("Extracting \(archive.name)") { control in
                try reading(open, control, kept: kept) { session -> [ExtractLeft] in
                    let plan = try session.extractionPlan()
                    if plan.locked {
                        guard let password, !password.isEmpty else { kept.refuse("password"); throw ExtractRefused(words("password")) }
                        guard try session.unlock(password: password, index: plan.lockedIndex, control: control) else {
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
                        do {
                            let run = try await SaveRun.start(writer: vault, targets: [folder],
                                                              results: plan.files.map { .known(size: $0.size, thumbnail: false) })
                            // Stopped while it started: it is cancelled here, before its first write.
                            guard holder.set(run) else {
                                _ = await run.cancel()
                                throw ToolCancelled()
                            }
                            var made = [try await run.folder(name, in: folder, sources: sources)]
                            for (index, each) in plan.folders.enumerated() {
                                made.append(try await run.folder(each.name, in: made[Int(each.parent)], sources: sources))
                                progress(.folders(done: index + 1, of: plan.folders.count))
                            }
                            saving.set(folders: made)
                        } catch {
                            kept.save(error)
                            throw error
                        }
                    }
                    guard let run = holder.run else { throw ToolCancelled() }
                    let folders = saving.folders
                    for file in plan.files {
                        if let failure = saving.failure { throw failure }
                        try saving.slot(control)
                        let lease = ImagesPdf.Lease()
                        let into = folders[Int(file.folder)]
                        let count = plan.files.count
                        // Held whole, the file's declared size is charged; streamed, only what its stream holds.
                        let held = file.size <= holdBytes
                        let charge = held ? file.size : streamBytes
                        do {
                            // Charged before a byte is inflated: waits while the process holds 512 MB of results not yet
                            // uploaded, so a third large file never sits in memory beside two.
                            lease.take(charge, try ToolRuns.budget.produce(bytes: charge, control: control))
                        } catch {
                            lease.release()
                            saving.freeSlot()
                            throw error
                        }
                        if held {
                            let bytes: Data
                            do {
                                bytes = try session.extractFile(index: file.index, holdBytes: holdBytes, control: control)
                            } catch {
                                lease.release()
                                saving.freeSlot()
                                throw error
                            }
                            saving.add(Task {
                                defer {
                                    lease.release()
                                    saving.freeSlot()
                                }
                                do {
                                    // Its folder let go of or proven a family's: nothing more lands.
                                    try open.stands()
                                    _ = try await run.file(bytes, name: file.name, mime: nil, sources: sources, in: into)
                                    progress(.files(done: saving.landed(), of: count))
                                } catch {
                                    kept.save(error)
                                    saving.fail(error)
                                }
                            })
                            continue
                        }
                        // Too large to hold: its upload reads it as the core inflates it, on this thread.
                        let stream = EntryStream(size: file.size, control: control)
                        saving.add(Task {
                            defer {
                                lease.release()
                                saving.freeSlot()
                            }
                            do {
                                try open.stands()
                                _ = try await run.file(streaming: stream, name: file.name, mime: nil, sources: sources, in: into)
                                progress(.files(done: saving.landed(), of: count))
                            } catch {
                                // The entry refused or the run stopped (said by the run) is never the save path's failure.
                                if !stream.abandoned { kept.save(error) }
                                saving.fail(error)
                                stream.fail(error)
                            }
                        })
                        do {
                            try session.extractFileTo(index: file.index, sink: stream, control: control)
                            // Every byte came and checked out: its last chunk may go.
                            stream.finish()
                        } catch {
                            // Nothing of it completes: its upload fails reading, and is aborted.
                            stream.abandon(error)
                            throw error
                        }
                    }
                    return plan.left
                }
            }
            for task in saving.all() { await task.value }
            if let failure = saving.failure { throw failure }
            guard let run = holder.run else { throw ToolCancelled() }
            progress(.saving)
            try Task.checkCancellation()
            // Revoked while it saved: what it made is removed, never kept.
            try open.stands()
            _ = await TextSave.end(run)
            return Extracted(folder: saving.folders[0], left: left)
        }
        do {
            return try await withTaskCancellationHandler { try await job.value } onCancel: {
                // Stop: the save run stops first (its uploads end), so nothing waits on them.
                job.cancel()
                if let run = holder.stop() { Task { _ = await run.cancel() } }
            }
        } catch {
            let cancelled = Task.isCancelled || error is ToolCancelled || error is CancellationError
            job.cancel()
            // From here a run registered late cancels itself before its first write.
            let run = holder.stop()
            let stopped = await run?.cancel()
            for task in saving.all() { task.cancel() }
            for task in saving.all() { await task.value }
            if let refusal = kept.sessionRefusal { throw refusal }
            // Its folder let go of or proven a family's: the family's words, what was made removed.
            if let family = (kept.saved ?? error) as? ArchiveFailure { throw family }
            if let stopped, cancelled { throw stopped }
            if let saved = kept.saved { throw saved }
            // What could not be removed is said with the failure.
            if let stopped, stopped.cleanup.leavesSome { throw ExtractRefused("\(message(of: kept.refused ?? error)) \(stopped.message)") }
            throw thrown(error, kept)
        }
    }

    static func message(of error: Error) -> String {
        (error as? ToolFailed)?.message ?? (error as? WordedError)?.errorDescription ?? ErrorWords.say(error) ?? toolFailedMessage()
    }

    /*
     * The save run once it has started, for the clean-up wherever the run stops. Once stopped, a run
     * registered late (its start answered after the Stop) is refused, and cancels itself before its first write.
     */
    typealias RunHolder = LateHolder<SaveRun>

    final class LateHolder<Held: AnyObject & Sendable>: @unchecked Sendable {
        private let lock = NSLock()
        private var held: Held?
        private var stopped = false
        var run: Held? { lock.withLock { held } }
        /* False when the run was stopped first: the caller cancels it. */
        func set(_ run: Held) -> Bool {
            lock.withLock {
                if stopped { return false }
                held = run
                return true
            }
        }
        /* Stops it: the run held now, for its clean-up. */
        func stop() -> Held? { lock.withLock { stopped = true; return held } }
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
