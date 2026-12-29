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

    /*
     * `body` in its turn. Cancelled while it waits, it never runs, and nobody's turn is lost. `unless`: asked before it would wait,
     * and then it goes away instead.
     */
    public nonisolated func run<T: Sendable>(unless: @Sendable () -> Bool = { false }, _ body: @Sendable () async throws -> T) async throws -> T {
        try await take(unless)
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

    /* Whoever waits now goes away without a turn. Not by a task called off meanwhile: others wait by then, for something else. */
    func sendAway() {
        guard !Task.isCancelled else { return }
        for one in waiting { one.go.resume(throwing: CancellationError()) }
        waiting = []
    }

    private func take(_ unless: @Sendable () -> Bool) async throws {
        try Task.checkCancellation()
        if free > 0 { free -= 1; return }
        guard !unless() else { throw CancellationError() }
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

/* A request of Files' for several small pictures. */
public enum FilesPictures {
    /*
     * One after another, each answer told on its own: one that can't be had doesn't stop the rest. A cancelled request throws,
     * and tells nothing more of any picture.
     */
    public static func serve<ID>(_ ids: [ID], picture: (ID) async throws -> Data?, answer: (ID, Result<Data?, Error>) async -> Void) async throws {
        for id in ids {
            try Task.checkCancellation()
            let got: Result<Data?, Error>
            do { got = .success(try await picture(id)) } catch {
                try Task.checkCancellation()
                got = .failure(error)
            }
            await answer(id, got)
        }
    }
}
