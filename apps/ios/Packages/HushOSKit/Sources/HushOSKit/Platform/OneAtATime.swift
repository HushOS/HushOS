import Foundation

/*
 * One run of `body` at a time. A call while one runs waits for it, and `body` runs once more after it, for everything asked
 * meanwhile: what the running one read may be out of date, and two at once would undo each other's work (the app's account
 * check: each forgot the last session, so one ended the vault the other went on to install).
 */
@MainActor public final class OneAtATime {
    private let body: @MainActor () async -> Void
    private var running: Task<Void, Never>?
    private var again = false

    public init(_ body: @escaping @MainActor () async -> Void) { self.body = body }

    public func run() async {
        if let running {
            again = true
            return await running.value
        }
        let task = Task { @MainActor in
            defer { self.running = nil }
            repeat {
                self.again = false
                await self.body()
            } while self.again
        }
        running = task
        await task.value
    }
}
