import Foundation
import Synchronization

/*
 * One picture at a time, for a process that iOS ends when it takes too much. Whoever asks has an answer by `end`, whatever is under
 * way then: the wait for the turn, a mark being written, the drawing. The turn itself is over only when the work is: a decoder can't
 * be told to stop, and holds its memory until it has. While one is overdue nobody waits behind it, and their files go up without a picture.
 */
final class PictureTurn: Sendable {
    /* A process has one: what it may take is for all of it. */
    static let shared = PictureTurn()

    private enum State { case free, working, overdue }
    private let state = Mutex(State.free)
    private let turns = Turns(1)

    func make(until end: ContinuousClock.Instant, _ work: @escaping @Sendable () async -> Data?) async -> Data? {
        guard state.withLock({ $0 != .overdue }) else { return nil }
        let working = Task { [self] () -> Data? in
            try? await turns.run { () -> Data? in
                state.withLock { $0 = .working }
                defer { state.withLock { $0 = .free } }
                return await work()
            }
        }
        return await Thumbnails.inTime(end) { await working.value } late: { [self] in
            working.cancel()
            // Called off is another thing: its work ends soon, and the next one waits for that.
            if end <= .now { state.withLock { if $0 == .working { $0 = .overdue } } }
        }
    }
}
