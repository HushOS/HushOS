import Foundation

/*
 * Where small pictures are fetched from, asked for a hundred at a time (the server's limit): a screen of rows asks for each
 * its own, all within a moment, and one request answers them together. Each workspace apart, since one the server refuses
 * says nothing of another.
 */
actor ThumbnailAddresses {
    static let most = 100
    /* How long the first of them waits for others. */
    private let pause: Duration
    private let ask: @Sendable (_ workspaceId: String, _ versionIds: [String]) async throws -> ThumbnailUrls
    private var waiting: [String: [(version: String, reply: CheckedContinuation<String?, any Error>)]] = [:]

    init(pause: Duration = .milliseconds(15), ask: @escaping @Sendable (String, [String]) async throws -> ThumbnailUrls) {
        self.pause = pause
        self.ask = ask
    }

    /* Nil when the server has no such version for this account. */
    func address(of versionId: String, in workspaceId: String) async throws -> String? {
        try await withCheckedThrowingContinuation { reply in
            let first = waiting[workspaceId] == nil
            waiting[workspaceId, default: []].append((versionId, reply))
            guard first else { return }
            Task {
                try? await Task.sleep(for: pause)
                send(workspaceId)
            }
        }
    }

    private func send(_ workspaceId: String) {
        let all = waiting.removeValue(forKey: workspaceId) ?? []
        for start in stride(from: 0, to: all.count, by: Self.most) {
            let some = all[start ..< min(start + Self.most, all.count)]
            Task {
                do {
                    let urls = try await ask(workspaceId, some.map(\.version)).urls
                    let found = Dictionary(urls.map { ($0.versionId.lowercased(), $0.url) }, uniquingKeysWith: { first, _ in first })
                    for one in some { one.reply.resume(returning: found[one.version.lowercased()]) }
                } catch {
                    for one in some { one.reply.resume(throwing: error) }
                }
            }
        }
    }
}
