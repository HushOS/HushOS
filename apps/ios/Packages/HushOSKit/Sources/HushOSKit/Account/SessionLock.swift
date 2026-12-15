import Foundation

/*
 * The app group's lock over the stored session, shared by the app and its extensions (a `flock` on a file in the group's
 * container, which every process opens for itself). Two things hold it: a sign-in, from its account claim to the session
 * stored (`Auth.openSession`), and a removal's wipe, from its last look at the stored session through every destructive
 * step (`Devices.forgetRemoved`). So a sign-in in Files lands either before the wipe's look, which then stops, or after
 * the wipe, which then never touches it. Held briefly, never across a network request: a process the system suspends while
 * it holds a lock in the group's container is killed, so the hold also asks the system for time.
 */
public enum SessionLock {
    /* A test's own lock file in place of the group's. */
    @TaskLocal static var file: String?

    static var path: String {
        file ?? Unbacked.folder(Unbacked.group.appendingPathComponent("local", isDirectory: true)).appendingPathComponent("session.lock").path
    }

    /* The lock wasn't had in time: whatever holds it (a wipe, another sign-in) is taking longer. Nothing was done. */
    public struct Busy: WordedError, Equatable {
        public init() {}
        public var errorDescription: String? { "HushOS is still finishing with the last session on this device. Try again in a moment." }
    }

    /* `body` holding the lock, which is waited for up to `patience` seconds; `Busy`, and `body` not run, when it isn't had. */
    public static func hold<T>(patience: TimeInterval = 15, isolation: isolated (any Actor)? = #isolation, _ body: () async throws -> T) async throws -> T {
        let lock = open(path, O_RDWR | O_CREAT | O_CLOEXEC, 0o600)
        guard lock >= 0 else { throw Busy() }
        defer { close(lock) }
        let deadline = Date().addingTimeInterval(patience)
        while flock(lock, LOCK_EX | LOCK_NB) != 0 {
            guard errno == EWOULDBLOCK || errno == EINTR, Date() < deadline else { throw Busy() }
            try? await Task.sleep(for: .milliseconds(20))
        }
        defer { flock(lock, LOCK_UN) }
        let time = SystemTime.ask()
        defer { time.done() }
        return try await body()
    }
}

/* Time the system has promised not to suspend this process in (`performExpiringActivity`), until `done`. */
private final class SystemTime: @unchecked Sendable {
    private let finished = DispatchSemaphore(value: 0)

    static func ask() -> SystemTime {
        let time = SystemTime()
        #if os(iOS)
        ProcessInfo.processInfo.performExpiringActivity(withReason: "Finishing with a session") { expired in
            if !expired { time.finished.wait() }
        }
        #endif
        return time
    }

    func done() { finished.signal() }
}
