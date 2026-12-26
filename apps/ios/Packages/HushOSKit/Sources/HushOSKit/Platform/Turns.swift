import Foundation

/*
 * At most `limit` of something at once, first come first served. The Files extension fetches small pictures under one: Files asks
 * for a whole folder's at a time, in as many calls as it likes, and iOS ends an extension at 20 MB.
 */
public actor Turns {
    private var free: Int
    private var waiting: [(id: UUID, go: CheckedContinuation<Void, Error>)] = []

    public init(_ limit: Int) { free = limit }

    var waitingCount: Int { waiting.count }
    var freeCount: Int { free }

    /* `body` in its turn. Cancelled while it waits, it never runs, and nobody's turn is lost. */
    public nonisolated func run<T: Sendable>(_ body: @Sendable () async throws -> T) async throws -> T {
        try await take()
        do {
            // Cancelled just as its turn came.
            try Task.checkCancellation()
            let made = try await body()
            await give()
            return made
        } catch {
            await give()
            throw error
        }
    }

    private func take() async throws {
        try Task.checkCancellation()
        if free > 0 { free -= 1; return }
        let id = UUID()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (go: CheckedContinuation<Void, Error>) in
                if Task.isCancelled { go.resume(throwing: CancellationError()) } else { waiting.append((id: id, go: go)) }
            }
        } onCancel: {
            Task { await self.leave(id) }
        }
    }

    private func leave(_ id: UUID) {
        guard let at = waiting.firstIndex(where: { $0.id == id }) else { return }
        waiting.remove(at: at).go.resume(throwing: CancellationError())
    }

    private func give() {
        if waiting.isEmpty { free += 1 } else { waiting.removeFirst().go.resume() }
    }
}
