import Foundation
import Synchronization

/*
 * One picture at a time, for a process that iOS ends when it takes too much. Whoever asks has an answer by `end`, whatever is under
 * way then: the wait for the turn, a mark being written, the drawing. The turn itself is over only when the work is: a decoder can't
 * be told to stop, and holds its memory until it has. Past its own deadline nobody waits behind it, whether or not somebody still
 * waits for its picture, and their files go up without one.
 */
final class PictureTurn: Sendable {
    /* A process has one: what it may take is for all of it. */
    static let shared = PictureTurn()

    /* When what is under way should have ended. Nil while nothing is. */
    private let due = Mutex<ContinuousClock.Instant?>(nil)
    private let turns = Turns(1)

    func make(until end: ContinuousClock.Instant, _ work: @escaping @Sendable () async -> Data?) async -> Data? {
        await Thumbnails.inTime(end) { [self] () -> Data? in
            try? await turns.run(unless: { [self] in due.withLock { $0.map { $0 <= .now } ?? false } }) { () -> Data? in
                // Its turn can come just before it is told that its time is over.
                guard end > .now else { return nil }
                due.withLock { $0 = end }
                let timer = Task { [turns] in
                    try await Task.sleep(until: end, clock: .continuous)
                    await turns.sendAway()
                }
                defer {
                    timer.cancel()
                    due.withLock { $0 = nil }
                }
                return await work()
            }
        }
    }
}
