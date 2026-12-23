import Foundation

/*
 * The registrations of this phone's device under way (`Auth.registerDevice`), by session. A sign-in goes on without its own,
 * so nothing that needs the outcome may take a registration still out for a phone without a key: the device list, the two-step
 * settings and a step before a change wait for it here (`settled`). And only one is out for a session: the server takes the
 * first key it is sent, and that has to be the one another device just approved, never one a session check made meanwhile.
 */
actor DeviceRegistrations {
    static let shared = DeviceRegistrations()
    private var running: [String: Task<Void, Error>] = [:]

    /* `work` begun for the session `tag` names, or what is already out for it. */
    @discardableResult
    func begin(_ tag: String, _ work: @escaping @Sendable () async throws -> Void) -> Task<Void, Error> {
        if let out = running[tag] { return out }
        let task = Task {
            defer { running[tag] = nil }
            try await work()
        }
        running[tag] = task
        return task
    }

    /* Returns once nothing is out for `session`, whatever became of it. */
    func settled(_ session: SharedKeychain.Session?) async {
        guard let tag = session?.tag, let out = running[tag] else { return }
        _ = await out.result
    }

    /*
     * What `ask` answers once nothing is out for the session it asks under: found once, for the wait and the request alike.
     * `owner`'s, whose caller judges the answer; or the one in use, whose answer is nobody's once another took its place.
     */
    func reading<T: Sendable>(as owner: SharedKeychain.Session?, _ ask: @Sendable (SharedKeychain.Session) async throws -> T) async throws -> T {
        let session = try owner ?? Auth.session()
        func stands() throws { if owner == nil, Auth.currentSession?.tag != session.tag { throw CancellationError() } }
        await settled(session)
        try stands()
        let answer: Result<T, Error>
        do { answer = .success(try await ask(session)) } catch { answer = .failure(error) }
        try stands()
        return try answer.get()
    }
}
