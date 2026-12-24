import Foundation

/*
 * Asked of a vault whose session has ended here (`Vault.close`). It is no answer: neither the server nor this device said
 * anything, so nobody may take it for "no files", "gone" or "nothing waiting". A write already sent may have landed. Nothing is
 * said of it on screen, since whoever asked went with the session.
 */
public struct SessionOver: WordedError, Equatable {
    public init() {}
    public var errorDescription: String? { "Sign in to HushOS to see your files." }
}

/*
 * The requests of one session, cut off as it ends: none begins from then on, and the answer of one under way is nobody's. One
 * that hangs would keep the turn the next session's list waits for. The URLSession isn't invalidated: a request begun on it
 * just then would stop the app.
 */
final class SessionCalls: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var ended = false
    private let running = NSHashTable<URLSessionTask>.weakObjects()

    var over: Bool { lock.withLock { ended } }

    func standing() throws { if over { throw SessionOver() } }

    func begun(_ task: URLSessionTask) {
        let late = lock.withLock { () -> Bool in
            if !ended { running.add(task) }
            return ended
        }
        if late { task.cancel() }
    }

    /* False when it had ended already. */
    func end() -> Bool {
        let cut = lock.withLock { () -> [URLSessionTask]? in
            guard !ended else { return nil }
            ended = true
            return running.allObjects
        }
        cut?.forEach { $0.cancel() }
        return cut != nil
    }

    func urlSession(_ session: URLSession, didCreateTask task: URLSessionTask) { begun(task) }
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

    func standing() throws { try api.calls.standing() }

    /* The error for a key that isn't held: whoever asks after the end is told so, never as if the server had answered. */
    func notOpened(_ what: String = "Node not opened") -> any Error { isOver ? SessionOver() : DriveAPIError.server(500, what) }

    /* The error for a row that isn't among those opened: once the session is over none is, which says nothing of the item. */
    func notThere(_ words: String) -> any Error { isOver ? SessionOver() : DriveAPIError.notFound(words) }

    /*
     * The session ended (a sign-out, a session the server ended, another vault in its place), whoever still holds this object:
     * every call is refused from here on, what is under way is cut off, and keys and names leave memory as soon as the vault's
     * turn comes. What waits on the disk (uploads, edits, kept files) isn't touched; the next session goes on with it.
     */
    public nonisolated func close() {
        guard api.calls.end() else { return }
        areaLedger.clear()
        Task { await self.letGo() }
    }
}
