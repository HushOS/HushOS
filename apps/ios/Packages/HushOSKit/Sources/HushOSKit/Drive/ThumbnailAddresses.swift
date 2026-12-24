import Foundation

/*
 * Where small pictures are fetched from, asked for a hundred at a time (the server's limit): a screen of rows asks for each
 * its own, all within a moment, and one request answers them together. Each workspace apart, since one the server refuses
 * says nothing of another. One cancelled hears so at once, and a request nobody waits for any more isn't sent, or is stopped.
 */
actor ThumbnailAddresses {
    static let most = 100
    /* How long the first of them waits for others. */
    private let pause: Duration
    private let ask: @Sendable (_ workspaceId: String, _ versionIds: [String]) async throws -> ThumbnailUrls
    private var next = 0
    /* Whoever waits still, by number. */
    private var replies: [Int: CheckedContinuation<String?, any Error>] = [:]
    private var waiting: [String: [(id: Int, version: String)]] = [:]
    /* What was asked of the server, by its first one's number. */
    private var sent: [Int: (ids: [Int], request: Task<Void, Never>)] = [:]

    init(pause: Duration = .milliseconds(15), ask: @escaping @Sendable (String, [String]) async throws -> ThumbnailUrls) {
        self.pause = pause
        self.ask = ask
    }

    /* Nil when the server has no such version for this account. */
    func address(of versionId: String, in workspaceId: String) async throws -> String? {
        next += 1
        let id = next
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { reply in
                // Cancelled before it stood here, when `leave` finds nobody.
                guard !Task.isCancelled else { return reply.resume(throwing: CancellationError()) }
                replies[id] = reply
                let first = waiting[workspaceId] == nil
                waiting[workspaceId, default: []].append((id, versionId))
                guard first else { return }
                Task {
                    try? await Task.sleep(for: pause)
                    send(workspaceId)
                }
            }
        } onCancel: {
            Task { await leave(id) }
        }
    }

    private func leave(_ id: Int) {
        replies.removeValue(forKey: id)?.resume(throwing: CancellationError())
        sent.values.first { $0.ids.contains(id) && $0.ids.allSatisfy { replies[$0] == nil } }?.request.cancel()
    }

    private func send(_ workspaceId: String) {
        let all = (waiting.removeValue(forKey: workspaceId) ?? []).filter { replies[$0.id] != nil }
        for start in stride(from: 0, to: all.count, by: Self.most) {
            let some = all[start ..< min(start + Self.most, all.count)]
            let batch = all[start].id
            sent[batch] = (some.map(\.id), Task {
                do {
                    let urls = try await ask(workspaceId, some.map(\.version)).urls
                    let found = Dictionary(urls.map { ($0.versionId.lowercased(), $0.url) }, uniquingKeysWith: { first, _ in first })
                    for one in some { replies.removeValue(forKey: one.id)?.resume(returning: found[one.version.lowercased()]) }
                } catch {
                    for one in some { replies.removeValue(forKey: one.id)?.resume(throwing: error) }
                }
                sent[batch] = nil
            })
        }
    }
}
