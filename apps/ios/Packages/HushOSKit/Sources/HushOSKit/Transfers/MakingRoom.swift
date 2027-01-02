import Foundation

/*
 * A drive may hold twice its space for a while, most of it earlier versions that are being cleared
 * (docs/version-history-design.md 3). Past that the server lets nothing in until it got further, and says when to ask again: 503
 * with `retryInSeconds`. That is no refusal and no server in trouble: whatever wanted in waits `wait`, for as long as it takes, and
 * asks again with the same size, which is how the server knows what it still makes room for. Said only where an upload or a copy
 * begins (DriveAPI), so nothing was made yet. The web's `makingRoom` (packages/drive/src/making-room.ts); all go by
 * e2e/fixtures/versions/cases.json. Somebody who doesn't wait is told its words.
 */
public struct MakingRoom: WordedError, Equatable {
    /* What an upload or a copy says of itself meanwhile. */
    public static let words = "Making room"
    static let longest: TimeInterval = 15 * 60

    public let wait: TimeInterval
    public var errorDescription: String? { "\(Self.words). Try again in a few minutes." }

    /* Nil where the server says something else: a 503 with no word of when is a server in trouble. */
    init?(status: Int, body: [String: Any]?) {
        guard status == 503, DriveAPIError.ownCode(body) != nil, let seconds = ((body?["data"] as? [String: Any])?["retryInSeconds"] as? NSNumber)?.doubleValue,
              seconds > 0 else { return nil }
        wait = min(max(seconds, 1), Self.longest)
    }

    /*
     * Whether a look after the wait told nothing, so the wait goes on. Never a failure of this phone's own: what it no longer holds (a
     * share proven a family's meanwhile) isn't there a minute later either.
     */
    static func waitsOn(_ error: any Error) -> Bool {
        if case GuardError.late = error { return true }
        return error is CatchingUp || Offline.unanswered(error)
    }

    /* When something that waits is asked about again. */
    public func next(after now: Date = Date()) -> Date { now.addingTimeInterval(wait) }

    /* Whether that time came; one further off than the longest wait was written by a clock that was set back since. */
    public static func isDue(_ next: Date, now: Date = Date()) -> Bool { next <= now || next > now.addingTimeInterval(longest) }
}

/* Somebody who waits with a copy while the app is open: `making` hears when it begins to wait and goes on. Cancelling the task ends it. */
public struct RoomWait: Sendable {
    let rest: @Sendable (TimeInterval) async throws -> Void
    let making: @Sendable (Bool) -> Void

    public init(rest: @escaping @Sendable (TimeInterval) async throws -> Void = { try await Task.sleep(for: .seconds($0)) }, making: @escaping @Sendable (Bool) -> Void = { _ in }) {
        self.rest = rest
        self.making = making
    }
}

/* One wait's pauses, which Cancel ends at once, and every later one of it. */
public final class RoomPause: @unchecked Sendable {
    private let lock = NSLock()
    private var ended = false
    private var resting: Task<Void, any Error>?

    public init() {}

    public func rest(_ seconds: TimeInterval) async throws {
        let task = Task { try await Task.sleep(for: .seconds(seconds)) }
        let over = lock.withLock { () -> Bool in
            resting = task
            return ended
        }
        if over { task.cancel() }
        try await withTaskCancellationHandler { try await task.value } onCancel: { task.cancel() }
    }

    public func end() {
        lock.withLock { () -> Task<Void, any Error>? in
            ended = true
            return resting
        }?.cancel()
    }
}

/*
 * A key number asked for an upload or a copy the server then had no room for. Nothing took it, so the next ask for the same thing
 * takes it again, and a long wait doesn't use one up a minute. Only for the folder it was drawn for, as it was: once a key change
 * reached the folder the number may be older than that key, and a family let go of since may have gone on without this device. An
 * ask takes it out of `Vault.unusedNumbers` before anything else, so any other end of it, an unanswered one included, leaves none.
 */
struct UnusedNumber {
    let number: UInt64
    private let folder: NodeRef
    private let folderEpoch: UInt64
    private let standing: FolderStanding

    init(_ number: UInt64, for folder: Opened, standing: FolderStanding) {
        (self.number, self.folder, folderEpoch, self.standing) = (number, folder.ref, folder.node.keyEpoch, standing)
    }

    func number(for folder: Opened, standing: FolderStanding) -> UInt64? {
        self.folder == folder.ref && folderEpoch == folder.node.keyEpoch && standing.anywhere != nil && self.standing == standing ? number : nil
    }
}
