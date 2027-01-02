import Foundation

/*
 * Asked of a vault whose session has ended here (`Vault.close`). It is no answer: neither the server nor this device said
 * anything, so nobody may take it for "no files", "gone" or "nothing waiting". A write already sent may have landed. Nothing is
 * said of it on screen, since whoever asked went with the session.
 */
public struct SessionOver: WordedError, Equatable {
    /* The app was locked (AppLock), and the session stands: the unlock opens a new vault of it. */
    public let locked: Bool
    public init(locked: Bool = false) { self.locked = locked }
    public var errorDescription: String? { locked ? "Unlock HushOS first." : "Sign in to HushOS to see your files." }
}

/*
 * The requests of one session, cut off as it ends: none begins from then on, and the answer of one under way is nobody's. One
 * that hangs would keep the turn the next session's list waits for. The URLSession isn't invalidated: a request begun on it
 * just then would stop the app.
 */
final class SessionCalls: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private enum Ending { case not, locked, over }
    private var ending = Ending.not
    private let running = NSHashTable<URLSessionTask>.weakObjects()
    /* Pauses in it (`resting`), each with what ends it. */
    private var pauses: [UUID: @Sendable () -> Void] = [:]
    /* Those a lock leaves be. */
    private let outlasting = NSHashTable<URLSessionTask>.weakObjects()

    /*
     * Set around what goes on over a lock of the app: a file being sealed then is sealed to its end, which needs nothing the lock
     * took. The end of the session ends it as everything.
     */
    @TaskLocal static var outlasts = false

    var over: Bool { isOver(outlasts: Self.outlasts) }

    func isOver(outlasts: Bool) -> Bool { lock.withLock { ended(outlasts) } }
    private func ended(_ outlasts: Bool) -> Bool { ending == .over || ending == .locked && !outlasts }

    func standing() throws { if over { throw said } }
    var said: SessionOver { lock.withLock { SessionOver(locked: ending == .locked) } }

    func begun(_ task: URLSessionTask, outlasts: Bool = SessionCalls.outlasts) {
        let late = lock.withLock { () -> Bool in
            guard !ended(outlasts) else { return true }
            (outlasts ? outlasting : running).add(task)
            return false
        }
        if late { task.cancel() }
    }

    /* False when it had ended already. */
    func end(locked: Bool = false) -> Bool {
        let cut = lock.withLock { () -> [URLSessionTask]? in
            guard ending == .not || ending == .locked && !locked else { return nil }
            ending = locked ? .locked : .over
            return running.allObjects + (locked ? [] : outlasting.allObjects)
        }
        cut?.forEach { $0.cancel() }
        if cut != nil { lock.withLock { Array(pauses.values) }.forEach { $0() } }
        return cut != nil
    }

    /* A long pause, cut off as a request is: what waits may hold a plain file meanwhile, which goes with the session. */
    func resting(_ pause: @escaping @Sendable () async throws -> Void) async throws {
        try standing()
        let id = UUID(), task = Task { try await pause() }
        lock.withLock { pauses[id] = { task.cancel() } }
        defer { lock.withLock { pauses[id] = nil } }
        // Ended just before it was written down.
        if over { task.cancel() }
        do { try await withTaskCancellationHandler { try await task.value } onCancel: { task.cancel() } } catch {
            try standing()
            throw error
        }
    }

    func urlSession(_ session: URLSession, didCreateTask task: URLSessionTask) { begun(task, outlasts: false) }

    /* Hears of a request's task where nothing of the task asking for it is known. */
    var watching: any URLSessionTaskDelegate { Self.outlasts ? Outlasting(calls: self) : self }
    private final class Outlasting: NSObject, URLSessionTaskDelegate {
        private let calls: SessionCalls
        init(calls: SessionCalls) { self.calls = calls }
        func urlSession(_ session: URLSession, didCreateTask task: URLSessionTask) { calls.begun(task, outlasts: true) }
    }
}

/*
 * Hears a request's 401 as soon as its status is here, once: the body may never come, or be cut off, and whoever asked may be gone
 * by then. Nothing of a session that ended here is heard.
 */
final class Hears401: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    private let session: SharedKeychain.Session, calls: SessionCalls?, outlasts = SessionCalls.outlasts, home = SessionVerdicts.home
    private let lock = NSLock()
    private var isHeard = false
    private var response: NSKeyValueObservation?

    init(_ session: SharedKeychain.Session, _ calls: SessionCalls? = nil) { (self.session, self.calls) = (session, calls) }

    func urlSession(_ session: URLSession, didCreateTask task: URLSessionTask) {
        calls?.begun(task, outlasts: outlasts)
        watch(task)
    }

    func watch(_ task: URLSessionTask) {
        response = task.observe(\.response) { [weak self] task, _ in self?.heard((task.response as? HTTPURLResponse)?.statusCode ?? 0) }
    }

    func heard(_ status: Int) {
        guard status == 401, calls?.isOver(outlasts: outlasts) != true, lock.withLock({ defer { isHeard = true }; return !isHeard }) else { return }
        SessionVerdicts.$home.withValue(home) { SessionVerdicts.heard(status, session) }
    }
}

extension Data {
    /*
     * Its bytes overwritten, if nobody else holds them. A copy somebody took meanwhile (a seal under way) keeps its own: writing
     * to shared bytes gives the writer new ones, so nothing is ever sealed under zeroes.
     */
    mutating func wipe() { resetBytes(in: startIndex ..< endIndex) }
}

extension Vault {
    /* Whether its session ended here. Read without waiting for the vault's turn. */
    public nonisolated var isOver: Bool { api.calls.over }
    nonisolated var isLocked: Bool { isOver && api.calls.said.locked }

    func standing() throws { try api.calls.standing() }

    /* The error for a key that isn't held: whoever asks after the end is told so, never as if the server had answered. */
    func notOpened(_ what: String = "Node not opened") -> any Error { isOver ? api.calls.said : DriveAPIError.server(DriveAPIError.own, what) }

    /* The error for a row that isn't among those opened: once the session is over none is, which says nothing of the item. */
    func notThere(_ words: String) -> any Error { isOver ? api.calls.said : DriveAPIError.notFound(words) }

    /*
     * The session ended (a sign-out, a session the server ended, another vault in its place), whoever still holds this object:
     * every call is refused from here on, what is under way is cut off, and keys and names leave memory as soon as the vault's
     * turn comes. What waits on the disk (uploads, edits, kept files) isn't touched; the next session goes on with it.
     * `locked`: the app was, so what `SessionCalls.outlasts` says goes on, and the session stands.
     */
    public nonisolated func close(locked: Bool = false) {
        guard api.calls.end(locked: locked) else { return }
        areaLedger.clear()
        Task { await self.letGo() }
    }
}
