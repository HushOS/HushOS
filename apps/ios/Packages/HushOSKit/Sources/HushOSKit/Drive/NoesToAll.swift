import Foundation

/*
 * What the server refused every file of a drive that is being asked for, whoever asked: a session that is over or an app too old
 * (`everyone`), the own drive, a family. Whether a 426 is about more than its own request is looked into first
 * (`DriveAPI.heardTooOld`).
 */
final class NoesToAll: @unchecked Sendable {
    static let everyone = "everyone", own = "own", families = "families"

    private let lock = NSLock()
    private var count: UInt64 = 0
    /* The last one by whose it is: one of the above, a workspace or a family. */
    private var said: [String: (at: UInt64, no: DriveAPIError)] = [:]
    private var looks = 0

    var now: UInt64 { lock.withLock { count } }
    private var isLookedInto: Bool { lock.withLock { looks > 0 } }

    func heard(_ no: DriveAPIError, for whose: String) {
        lock.withLock {
            count += 1
            said[whose] = (count, no)
        }
    }

    func lookedInto(_ look: () async -> DriveAPIError?) async {
        lock.withLock { looks += 1 }
        if let no = await look() { heard(no, for: Self.everyone) }
        lock.withLock { looks -= 1 }
    }

    /* The one that came since `before` to any of `whose`. */
    func since(_ before: UInt64, for whose: Set<String>) -> DriveAPIError? {
        lock.withLock { whose.union([Self.everyone]).compactMap { said[$0] }.filter { $0.at > before }.max { $0.at < $1.at }?.no }
    }

    /* The same, once what is being looked into is known; where that takes longer than `limit`, it is a no. */
    func settled(since before: UInt64, for whose: Set<String>, within limit: Duration = .seconds(20)) async throws -> DriveAPIError? {
        let end = ContinuousClock.now + limit
        while since(before, for: whose) == nil, isLookedInto {
            guard ContinuousClock.now < end else { return DriveAPI.tooOld }
            try await Task.sleep(for: .milliseconds(50))
        }
        return since(before, for: whose)
    }
}
