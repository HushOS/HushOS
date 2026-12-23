import Foundation
import HushOSCore

/*
 * The harness file tools run in (docs/file-tools-design.md, sections 2, 3 and 6), as the web's
 * workers do: one run at a time, a run started meanwhile waiting behind it; cancel; a watchdog
 * that stops a run reporting no progress for 30 seconds; and the 512 MiB budget of produced
 * plaintext waiting for upload, one for the process (`ToolRuns.budget`). The core holds the
 * run's control (RunControl), the seekable decrypting reader (VersionReader) and the budget;
 * this holds the order and the clock.
 *
 * Each run's work is the core's, blocking, so it runs on a thread of its own, never the
 * cooperative pool. A thread cannot be killed: cancel and the watchdog end the run for the
 * caller at once and fail the work's next read, produce or progress call, which stops it; a
 * fetch in flight is cancelled (StoreSource). The next run starts only once that thread has
 * really returned, so two runs never hold memory together; a tool that loops without calling
 * the core holds the queue until it returns.
 */

public enum ToolRunState: Sendable, Equatable {
    case waiting(behind: String)
    case running
    case done
    case failed(String)
    case cancelled
}

public struct ToolCancelled: Error, Equatable {}

/* A run that failed, in the person's words: the watchdog, or a tool that could not read the file. */
public struct ToolFailed: Error, Equatable, LocalizedError {
    public let message: String
    public init(_ message: String = toolFailedMessage()) { self.message = message }
    public var errorDescription: String? { message }
}

/* Settles once, from whichever comes first: the work, a cancel, the watchdog. */
private final class Outcome<T: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var result: Result<T, Error>?
    private var waiter: CheckedContinuation<Result<T, Error>, Never>?

    func finish(_ value: Result<T, Error>) {
        lock.lock()
        guard result == nil else { lock.unlock(); return }
        result = value
        let waiter = self.waiter
        self.waiter = nil
        lock.unlock()
        waiter?.resume(returning: value)
    }

    func value() async -> Result<T, Error> {
        await withCheckedContinuation { continuation in
            lock.lock()
            if let result {
                lock.unlock()
                continuation.resume(returning: result)
            } else {
                waiter = continuation
                lock.unlock()
            }
        }
    }
}

/*
 * Every live run, by what ends it; reachable without the actor, so a sign-out calls it from
 * anywhere. It marks them all ended in one step and only then ends each: ending one frees the slot,
 * and whoever is let in meanwhile finds the mark. A run looks at it when it is let in and again on
 * its thread, before the work; one the list doesn't hold is ended too.
 */
final class LiveRuns: @unchecked Sendable {
    private let lock = NSLock()
    private var runs: [(id: UUID, end: @Sendable () -> Void, ended: Bool)] = []

    func track(_ id: UUID, _ end: @escaping @Sendable () -> Void) {
        lock.lock(); runs.append((id, end, false)); lock.unlock()
    }

    func untrack(_ id: UUID) {
        lock.lock(); runs.removeAll { $0.id == id }; lock.unlock()
    }

    func isEnded(_ id: UUID) -> Bool {
        lock.lock(); defer { lock.unlock() }
        return runs.first { $0.id == id }?.ended ?? true
    }

    func endAll() {
        lock.lock()
        for at in runs.indices { runs[at].ended = true }
        let all = runs
        lock.unlock()
        for run in all { run.end() }
    }
}

public actor ToolRuns {
    public static let shared = ToolRuns()

    /*
     * Produced plaintext waiting for upload, for the whole process: a finished run's results
     * still count until the save path releases each one (uploaded or dropped). Tools produce
     * into it with their run's control.
     */
    public static let budget = ToolBudget(limitBytes: toolBudgetBytes())

    /* The watchdogs' own queue: their timers never wait on the cooperative pool. */
    private static let watchdogQueue = DispatchQueue(label: "com.hushos.tool-watchdog")

    private struct Waiter {
        let id: UUID
        let label: String
        let state: @Sendable (ToolRunState) -> Void
        let continuation: CheckedContinuation<Void, Error>
    }

    private var current: String?
    private var waiters: [Waiter] = []
    nonisolated let live = LiveRuns()

    /* Makes the thread a run's work goes on. */
    private let spawn: @Sendable (@escaping @Sendable () -> Void) -> Thread

    public init() { self.init(spawn: { Thread(block: $0) }) }

    init(spawn: @escaping @Sendable (@escaping @Sendable () -> Void) -> Thread) { self.spawn = spawn }

    /* Sign-out and account removal: every run ends, running or waiting, and none starts. */
    public nonisolated func cancelAll() {
        live.endAll()
    }

    /*
     * Runs `work` when no other run is going, on a thread of its own, under a fresh RunControl:
     * the work passes it to the core's reader and tools. `label` names the run to one waiting
     * behind it ("Extracting Photos.zip"). Throws ToolCancelled when the calling task is
     * cancelled (waiting or running) or cancelAll ends it, ToolFailed when the watchdog fires or
     * the work throws. `clock` is for tests; the apps measure on the system's clock.
     */
    public func run<T: Sendable>(
        _ label: String,
        watchdog: Duration = .milliseconds(Int(toolWatchdogMillis())),
        poll: Duration = .seconds(1),
        clock: ToolClock? = nil,
        state: @escaping @Sendable (ToolRunState) -> Void = { _ in },
        work: @escaping @Sendable (RunControl) throws -> T
    ) async throws -> T {
        let id = UUID()
        let millis = UInt64(watchdog.components.seconds) * 1000 + UInt64(watchdog.components.attoseconds / 1_000_000_000_000_000)
        let control = RunControl(watchdogMillis: millis, clock: clock)
        let outcome = Outcome<T>()
        // One cancellation for the run's whole life, in place before anything is announced: a
        // sign-out reaches it waiting, being let in, or running. The control is the latch.
        live.track(id) {
            control.cancel()
            outcome.finish(.failure(ToolCancelled()))
            Task { await self.drop(id) }
        }
        // A sign-out's mark comes before it reaches the control, which then ends here.
        let isEnded = { @Sendable [live] () -> Bool in
            if live.isEnded(id) { control.cancel() }
            return control.isEnded()
        }
        do {
            try await enter(id, label, state: state)
        } catch {
            live.untrack(id)
            throw error
        }
        // The handler is in place before the thread starts: a task cancelled already, or a run
        // ended while it waited or was being let in, ends here and never starts its work.
        let result = await withTaskCancellationHandler {
            // Checked before announcing it, so a run cancelled while it waited is never called running,
            // and after, so a sign-out from the .running callback starts nothing.
            let stop = { [live] () -> Result<T, Error> in
                live.untrack(id)
                self.leave()
                return .failure(ToolCancelled())
            }
            if Task.isCancelled || isEnded() { return stop() }
            state(.running)
            if Task.isCancelled || isEnded() { return stop() }
            // On a dispatch timer of its own: a watchdog on the cooperative pool waits behind whatever else runs there.
            let watcher = DispatchSource.makeTimerSource(queue: Self.watchdogQueue)
            let interval = DispatchTimeInterval.milliseconds(Int(poll.components.seconds) * 1000 + Int(poll.components.attoseconds / 1_000_000_000_000_000))
            watcher.schedule(deadline: .now() + interval, repeating: interval)
            watcher.setEventHandler {
                if control.checkWatchdog() { outcome.finish(.failure(ToolFailed())) }
            }
            watcher.resume()
            let live = self.live
            let thread = spawn {
                let result = Result {
                    // A sign-out while the thread was starting: the work never begins.
                    if isEnded() { try control.check() }
                    return try work(control)
                }.mapError { error -> Error in
                    if control.isCancelled() { return ToolCancelled() }
                    if control.timedOut() { return ToolFailed() }
                    return error as? ToolFailed ?? ToolFailed()
                }
                // Every reader the work made lets go of its chunks and its key now, held or not,
                // before anyone is told the run is over.
                control.finish()
                outcome.finish(result)
                watcher.cancel()
                live.untrack(id)
                Task { await self.leave() }
            }
            // The core's parsers recurse more than a secondary thread's default 512 KiB allows.
            thread.stackSize = 8 << 20
            thread.start()
            return await outcome.value()
        } onCancel: {
            control.cancel()
            outcome.finish(.failure(ToolCancelled()))
        }
        switch result {
        case .success(let value):
            state(.done)
            return value
        case .failure(let error):
            control.cancel()
            state(error is ToolCancelled ? .cancelled : .failed((error as? ToolFailed)?.message ?? toolFailedMessage()))
            throw error
        }
    }

    /* The run going now, by its label; nil when none is. */
    public var running: String? { current }

    private func enter(_ id: UUID, _ label: String, state: @escaping @Sendable (ToolRunState) -> Void) async throws {
        guard let ahead = current else {
            current = label
            return
        }
        state(.waiting(behind: ahead))
        do {
            try await withTaskCancellationHandler {
                try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                    waiters.append(Waiter(id: id, label: label, state: state, continuation: continuation))
                }
            } onCancel: {
                // Runs on the actor after the append above: the waiter is found, unless leave() already let it in.
                Task { await self.drop(id) }
            }
        } catch {
            state(.cancelled)
            throw ToolCancelled()
        }
    }

    private func drop(_ id: UUID) {
        guard let at = waiters.firstIndex(where: { $0.id == id }) else { return }
        waiters.remove(at: at).continuation.resume(throwing: ToolCancelled())
    }

    private func leave() {
        guard !waiters.isEmpty else {
            current = nil
            return
        }
        let next = waiters.removeFirst()
        current = next.label
        for waiter in waiters { waiter.state(.waiting(behind: next.label)) }
        next.continuation.resume()
    }
}

/*
 * The file tools' work a sign-out ends (AccountStore.wipe): the runs, the budget of what they made,
 * and the padding still draining. The process's own in the app, a store's own in a test: a sign-out
 * one test makes never ends the runs of another beside it.
 */
struct ToolWork: Sendable {
    static let process = ToolWork(runs: .shared, budget: ToolRuns.budget, drains: .shared)

    let runs: ToolRuns
    let budget: ToolBudget
    let drains: PaddingDrains

    init(runs: ToolRuns = ToolRuns(), budget: ToolBudget = ToolBudget(limitBytes: toolBudgetBytes()), drains: PaddingDrains = PaddingDrains()) {
        self.runs = runs
        self.budget = budget
        self.drains = drains
    }

    /*
     * No run goes on reading the account's files, and none starts. The results runs handed on are
     * the save path's to drop; the budget they were counted in starts empty. The padding drains go
     * too: they hold the old account's address and API client.
     */
    func end() {
        runs.cancelAll()
        budget.clear()
        drains.cancelAll()
    }
}

/*
 * The object store as the core's VersionReader reaches it. The core calls `fetch` on the run's
 * own thread (ToolRuns), which may block: the async fetch runs on a task of its own meanwhile,
 * and is cancelled as soon as the run ends, padding or not. Padding a run still owed when it
 * ended comes back through `drainLater`, for PaddingDrains to fetch in the background. Never hand
 * this to a reader used from the main thread or a cooperative one.
 */
public final class StoreSource: ObjectSource, @unchecked Sendable {
    private let control: RunControl?
    private let fetchRange: @Sendable (ByteRange) async throws -> Data
    private let drain: @Sendable ([ByteRange]) -> Void

    public init(
        control: RunControl? = nil,
        drainLater: @escaping @Sendable ([ByteRange]) -> Void = { _ in },
        _ fetch: @escaping @Sendable (ByteRange) async throws -> Data
    ) {
        self.control = control
        drain = drainLater
        fetchRange = fetch
    }

    public func fetch(range: ByteRange, drain: Bool) throws -> Data {
        let box = FetchBox()
        let done = DispatchSemaphore(value: 0)
        let fetchRange = self.fetchRange
        let task = Task.detached {
            do { box.result = .success(try await fetchRange(range)) } catch { box.result = .failure(error) }
            done.signal()
        }
        // In slices, so a run that ends meanwhile stops waiting (and fetching) within a twentieth of a second.
        while done.wait(timeout: .now() + .milliseconds(50)) == .timedOut {
            if control?.isEnded() == true {
                task.cancel()
                throw FetchError.Failed(reason: "Cancelled.")
            }
        }
        switch box.result! {
        case .success(let data): return data
        case .failure(let error): throw FetchError.Failed(reason: error.localizedDescription)
        }
    }

    public func drainLater(ranges: [ByteRange]) {
        drain(ranges)
    }
}

/*
 * The padding a cancelled run still owed (docs/file-tools-design.md, "Padding"): fetched in the
 * background, ciphertext only and thrown away, with no key and no plaintext, so the store still
 * sees the object read to its end, while the run's slot is already free for the next.
 * - One drain at a time for the process; at most `maxWaiting` wait behind it (more are dropped).
 * - Each range tried once (an expired address renewed once).
 * - A drain gives up after `maxBytes` of padding (`meteredMaxBytes` on a metered path) or
 *   `maxDuration`, whichever comes first; the deadline cancels a request still in flight.
 * - `cancelAll` (sign-out) drops every waiting drain and stops the current one at once,
 *   its request cancelled: the store then sees where that file ends.
 * The defaults cover the padding of any file well past the 4 GiB extraction ceiling (Padmé's
 * bucket adds at most about 12%) on an ordinary connection.
 */
public actor PaddingDrains {
    public static let shared = PaddingDrains()

    public struct Job: Sendable {
        let ranges: [ByteRange]
        let metered: Bool
        let generation: UInt64
        let fetch: @Sendable (ByteRange) async throws -> Void
    }

    /* What a sign-out reaches without waiting on the actor: the generation, and the request in flight. */
    private final class Live: @unchecked Sendable {
        private let lock = NSLock()
        private var generation: UInt64 = 0
        private var current: Task<Void, Never>?
        var now: UInt64 { lock.withLock { generation } }
        func set(_ task: Task<Void, Never>?) { lock.withLock { current = task } }
        func bump() { lock.withLock { generation += 1; current?.cancel() } }
    }

    private let maxBytes: UInt64
    private let meteredMaxBytes: UInt64
    private let maxDuration: Duration
    private let maxWaiting: Int
    private nonisolated let live = Live()
    private var waiting: [Job] = []
    private var draining = false

    public init(maxBytes: UInt64 = 1 << 30, meteredMaxBytes: UInt64 = 64 << 20, maxDuration: Duration = .seconds(600), maxWaiting: Int = 4) {
        self.maxBytes = maxBytes
        self.meteredMaxBytes = meteredMaxBytes
        self.maxDuration = maxDuration
        self.maxWaiting = maxWaiting
    }

    /*
     * The account's generation: a reader takes it when it is made and hands it back with what it
     * owes, so a run of the account a sign-out ended can't drain under the next one's.
     */
    public nonisolated var generation: UInt64 { live.now }

    /* Dropped if a sign-out came after `born` was taken. */
    public nonisolated func enqueue(_ ranges: [ByteRange], born: UInt64, metered: Bool = false, fetch: @escaping @Sendable (ByteRange) async throws -> Void) {
        guard born == live.now else { return }
        let job = Job(ranges: ranges, metered: metered, generation: born, fetch: fetch)
        Task { await self.add(job) }
    }

    /* Sign-out: nothing of the old account's goes on draining. */
    public nonisolated func cancelAll() {
        live.bump()
        Task { await self.dropWaiting() }
    }

    /* Whether nothing is draining or waiting: for tests. */
    public var idle: Bool { !draining && waiting.isEmpty }

    /* Only what the sign-out made stale: a job of the next account's may already be waiting. */
    private func dropWaiting() {
        let now = live.now
        waiting.removeAll { $0.generation != now }
    }

    private func add(_ job: Job) {
        guard job.generation == live.now, waiting.count < maxWaiting else { return }
        waiting.append(job)
        guard !draining else { return }
        draining = true
        Task { await self.drainAll() }
    }

    private func drainAll() async {
        while !waiting.isEmpty {
            let job = waiting.removeFirst()
            let deadline = ContinuousClock.now + maxDuration
            let cap = job.metered ? meteredMaxBytes : maxBytes
            var bytes: UInt64 = 0
            for range in job.ranges {
                if job.generation != live.now || bytes >= cap || ContinuousClock.now >= deadline { break }
                bytes += range.end - range.start + 1
                let fetch = Task { _ = try? await job.fetch(range) }
                live.set(fetch)
                // A cancelAll between the check and the set above: the request goes at once.
                if job.generation != live.now { fetch.cancel() }
                let alarm = Task {
                    try? await Task.sleep(until: deadline, clock: .continuous)
                    fetch.cancel()
                }
                await fetch.value
                alarm.cancel()
                live.set(nil)
            }
        }
        draining = false
    }
}

/* Written by the fetch's task before the semaphore is signalled, read after the wait: never at once. */
private final class FetchBox: @unchecked Sendable {
    var result: Result<Data, Error>?
}

/* Where a reader's ranges come from: the version's presigned address, renewed when it expires. */
private actor ObjectAddress {
    private var url: URL
    private let renew: @Sendable () async throws -> URL
    init(_ url: URL, renew: @escaping @Sendable () async throws -> URL) { self.url = url; self.renew = renew }
    var current: URL { url }
    func refresh() async throws { url = try await renew() }
}

/* `work`, cancelled as soon as `control`'s run ends (checked every twentieth of a second) or its caller is. */
func whileRunning<T: Sendable>(_ control: RunControl, _ work: @escaping @Sendable () async throws -> T) async throws -> T {
    let task = Task { try await work() }
    let watch = Task {
        while !Task.isCancelled {
            if control.isEnded() { task.cancel(); return }
            try? await Task.sleep(for: .milliseconds(50))
        }
    }
    defer { watch.cancel() }
    return try await withTaskCancellationHandler { try await task.value } onCancel: { task.cancel() }
}

/*
 * The first session refusal (a 401) met under a reader's own fetches: the core turns any failure of
 * its source into its own error, so the refusal is kept here for the caller to report for the
 * session that made the request (DriveStore.report), never lost as a read failure.
 */
public final class SessionRefusals: @unchecked Sendable {
    private let lock = NSLock()
    private var first: Error?

    public init() {}

    public var refused: Error? { lock.withLock { first } }

    func note(_ error: Error) {
        guard endsSession(error) else { return }
        lock.withLock { if first == nil { first = error } }
    }
}

public enum ToolReaders {
    /*
     * A reader over `opened` for a run under `control`: each chunk's range fetched through `api`,
     * retried as downloads are, the address renewed when it expires, and given up as soon as the
     * run ends (a wait between tries, an offline wait, or a request in flight).
     */
    public static func reader(
        api: DriveAPI, opened: OpenedVersion, workspaceId: String, control: RunControl, drains: PaddingDrains = .shared,
        refusals: SessionRefusals? = nil
    ) async throws -> VersionReader {
        // The account's drains as the reader is made (before any request): what it owes after a
        // sign-out is not drained.
        let born = drains.generation
        let versionId = opened.versionId
        let fresh: @Sendable () async throws -> URL = {
            guard let url = URL(string: try await api.versionURL(versionId, workspaceId: workspaceId).url) else {
                throw DriveAPIError.server(500, "Bad object URL")
            }
            return url
        }
        // The first address is asked for in the caller's task: cancelled with it, and when the run
        // ends. Renewals run inside a range's fetch, which the run's end (or a drain's deadline or
        // a sign-out) cancels already.
        let address = ObjectAddress(try await whileRunning(control, fresh), renew: fresh)
        // Padding owed when the run ended: once each, an expired address renewed once, in the background.
        let drainOnce: @Sendable (ByteRange) async throws -> Void = { range in
            do {
                _ = try await api.range(await address.current, range)
            } catch DriveAPIError.server(403, _) {
                try await address.refresh()
                _ = try await api.range(await address.current, range)
            }
        }
        let source = StoreSource(control: control, drainLater: { ranges in
            drains.enqueue(ranges, born: born, metered: NetworkWatch.shared.metered, fetch: drainOnce)
        }) { range in
            do {
                return try await Resumable.run(onExpired: { try await address.refresh() }) {
                    try await api.range(await address.current, range)
                }
            } catch {
                // A 401 renewing the address: kept, since the core says only that its read failed.
                refusals?.note(error)
                throw error
            }
        }
        return try VersionReader(source: source, content: opened.content, control: control)
    }
}

extension Vault {
    /* A seekable, decrypting reader over a file's version for a tool run under `control` (ToolReaders.reader). */
    public func toolReader(_ item: Opened, version: VersionListView? = nil, control: RunControl,
                           refusals: SessionRefusals? = nil) async throws -> VersionReader {
        try await ToolReaders.reader(api: api, opened: try openVersion(item, version: version), workspaceId: item.node.workspaceId, control: control,
                                     refusals: refusals)
    }
}
