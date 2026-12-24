import Foundation

/*
 * Which picture is fetched next as the timeline scrolls: what is on the screen first, then what is just beside it, and only what
 * was wanted last. One that didn't come is asked for again while it is wanted, later each time; at once when the network is back.
 */
public struct PhotoAsks<Key: Hashable & Sendable>: Sendable {
    /* Together, so that their addresses are asked for in few requests (`ThumbnailAddresses`). */
    public let atOnce: Int
    private var wanted: [Key] = []
    private var running: Set<Key> = []
    private var later: [Key: (tries: Int, at: ContinuousClock.Instant)] = [:]
    static var first: Duration { .seconds(10) }
    static var longest: Duration { .seconds(120) }
    /* The file's own row isn't open yet: a moment, and no failure. */
    static var unopened: Duration { .milliseconds(500) }

    public init(atOnce: Int) { self.atOnce = atOnce }

    /* In place of everything wanted before; what is on its way comes to its end. */
    public mutating func want(_ keys: [Key]) {
        wanted = keys
        let still = Set(keys)
        later = later.filter { still.contains($0.key) }
    }

    /* Those to begin now. */
    public mutating func begin(now: ContinuousClock.Instant, held: (Key) -> Bool) -> [Key] {
        var begun: [Key] = []
        for key in wanted {
            guard running.count < atOnce else { break }
            guard !running.contains(key), !held(key), later[key].map({ $0.at <= now }) ?? true else { continue }
            running.insert(key)
            begun.append(key)
        }
        return begun
    }

    /* When one that waits is due, if none of its kind ends before. */
    public var due: ContinuousClock.Instant? { later.lazy.filter { !running.contains($0.key) }.map(\.value.at).min() }

    public mutating func came(_ key: Key) {
        running.remove(key)
        later[key] = nil
    }

    public mutating func failed(_ key: Key, now: ContinuousClock.Instant) {
        guard running.remove(key) != nil, wanted.contains(key) else { return }
        let tries = later[key]?.tries ?? 0
        later[key] = (tries + 1, now + min(Self.first * (1 << min(tries, 4)), Self.longest))
    }

    public mutating func notYet(_ key: Key, now: ContinuousClock.Instant) {
        guard running.remove(key) != nil, wanted.contains(key) else { return }
        later[key] = (later[key]?.tries ?? 0, now + Self.unopened)
    }

    /* The network is back: whatever waits is due. */
    public mutating func again() { later = [:] }

    /* Another session's: what is on its way is nobody's any more. */
    public mutating func forget() { (wanted, running, later) = ([], [], [:]) }
}
