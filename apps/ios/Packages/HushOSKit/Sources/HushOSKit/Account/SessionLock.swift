import Foundation

/*
 * The app group's lock over the stored session: a `flock` on `local/session.lock`, which the app and its extensions each open
 * for themselves. An account's wipe holds it (`AccountWipe`), a start while it claims the phone for the stored session
 * (`SessionLaunch.claim`), and a sign-in while it claims the phone and stores its session (`Auth.land`), so a sign-in in the
 * Files sheet lands before the wipe's or the start's last look, which then stops, or after all of it.
 *
 * The system kills a process it suspends with a lock held in the group's container (0xdead10cc), so it is held only inside
 * time the system granted, 30 seconds at most, never across a request to the server, and never waited for on a blocked
 * thread. Nothing starts once that time is over (`Hold.stands`): the synchronous step under way finishes, then the lock goes.
 * A wait on the system (`Hold.whileStanding`) is given up then, not sat out.
 */
enum SessionLock {
    /* A test's own lock file in place of the group's, and its own answer to a request for time. */
    @TaskLocal static var file: String?
    @TaskLocal static var ask: @Sendable (Hold) -> Void = Hold.askSystem
    /* Tests: told of every try that found the lock held. */
    @TaskLocal static var tried: (@Sendable () -> Void)?

    /* None without the group's container: a file of this process's own orders nothing against another process. */
    private static var path: String? {
        if let file { return file }
        guard AppGroup.container != nil else { return nil }
        return Unbacked.local.appendingPathComponent("session.lock").path
    }

    /*
     * `body` holding the lock, or nil when it wasn't had: no time from the system, no container, or held elsewhere for all
     * of `patience`.
     */
    static func hold<T>(patience: Duration, isolation: isolated (any Actor)? = #isolation, _ body: (Hold) async throws -> T) async rethrows -> T? {
        let hold = Hold()
        let clock = Task {
            try await Task.sleep(for: .seconds(2))
            hold.refuse()
            try await Task.sleep(for: .seconds(28))
            hold.expire()
        }
        defer {
            clock.cancel()
            hold.end()
        }
        guard await hold.granted(by: ask), let path else { return nil }
        let descriptor = open(path, O_RDWR | O_CREAT | O_CLOEXEC, 0o600)
        guard descriptor >= 0 else { return nil }
        // Closing it lets the lock go: nothing more starts first, and the time ends after (above).
        defer {
            hold.expire()
            close(descriptor)
        }
        let deadline = ContinuousClock.now + patience
        while flock(descriptor, LOCK_EX | LOCK_NB) != 0 {
            guard errno == EWOULDBLOCK || errno == EINTR else { return nil }
            tried?()
            try? await Task.sleep(for: .milliseconds(20))
            // Asked before the next try, so a lock let go after the deadline lets nobody overdue in.
            guard hold.stands, !Task.isCancelled, ContinuousClock.now < deadline else { return nil }
        }
        guard hold.stands else { return nil }
        return try await body(hold)
    }
}

/* The time the system gave one hold of the lock: asked for, standing, then over. */
final class Hold: @unchecked Sendable {
    private enum Phase { case asked, standing, over }
    private let lock = NSLock()
    private var phase = Phase.asked
    private var waiting: [@Sendable () -> Void] = []
    private let ended = DispatchSemaphore(value: 0)

    /* Whether another step may start. */
    var stands: Bool { lock.withLock { phase == .standing } }

    /*
     * `performExpiringActivity`, which extensions have too. Its block runs on a thread of the system's and holds the time
     * until it returns; it is called again, expired, when the system wants it back. A Mac suspends nobody.
     */
    static let askSystem: @Sendable (Hold) -> Void = { hold in
        #if os(iOS)
        ProcessInfo.processInfo.performExpiringActivity(withReason: "Finishing with a session") { expired in
            if expired { hold.expire() } else if hold.grant() { hold.ended.wait() }
        }
        #else
        hold.grant()
        #endif
    }

    @discardableResult
    func grant() -> Bool { move(to: .standing, from: .asked) }
    /* No answer in time. */
    func refuse() { move(to: .over, from: .asked) }
    func expire() { move(to: .over) }
    /* The lock is let go, or was never had: the system has its time back. */
    fileprivate func end() {
        expire()
        ended.signal()
    }

    @discardableResult
    private func move(to next: Phase, from: Phase? = nil) -> Bool {
        let told: [@Sendable () -> Void]? = lock.withLock {
            guard phase != next, from == nil || phase == from else { return nil }
            phase = next
            defer { waiting = [] }
            return waiting
        }
        told?.forEach { $0() }
        return told != nil
    }

    /* `act` at the next move, or now when the hold isn't in `phase` any more. */
    private func after(_ phase: Phase, _ act: @escaping @Sendable () -> Void) {
        let now = lock.withLock { () -> Bool in
            if self.phase == phase { waiting.append(act) }
            return self.phase != phase
        }
        if now { act() }
    }

    fileprivate func granted(by ask: @Sendable (Hold) -> Void) async -> Bool {
        ask(self)
        await withCheckedContinuation { waiter in after(.asked) { waiter.resume() } }
        return stands
    }

    /* `work`'s answer, or nil as soon as the time is over: a wait on another process that never answers holds no lock. */
    func whileStanding<T: Sendable>(_ work: @escaping @Sendable () async -> T) async -> T? {
        let (answers, answer) = AsyncStream.makeStream(of: T?.self)
        after(.standing) { answer.yield(nil) }
        Task { answer.yield(await work()) }
        for await first in answers { return first }
        return nil
    }
}

/* A wipe (or another sign-in) held the session for all of the wait, or the last account's session wouldn't go: nothing was claimed or stored. */
public struct SessionBusy: WordedError, Equatable {
    public static let words = "HushOS is still finishing. Try again in a moment."
    public var errorDescription: String? { Self.words }
}

/* The person signed out while a change of theirs waited for the server: nothing more is sent for it, and what it brought is not stored. */
struct SignedOutMeanwhile: WordedError, Equatable {
    var errorDescription: String? { "HushOS was signed out meanwhile." }
}
