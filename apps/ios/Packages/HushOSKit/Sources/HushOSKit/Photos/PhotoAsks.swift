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
    /*
     * Whether what isn't on this phone is fetched. Not while hundreds of small ones fly by: what is here is drawn then, and the
     * rest is asked for once the page rests.
     */
    public var fetching = true { didSet { if fetching { away = [] } } }
    private var away: Set<Key> = []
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
            if running.contains(key) { continue }
            // Nothing is owed of these: not due again either, or the page would look for them without end.
            if away.contains(key) || held(key) {
                later[key] = nil
                continue
            }
            guard later[key].map({ $0.at <= now }) ?? true else { continue }
            running.insert(key)
            begun.append(key)
        }
        return begun
    }

    /* When one that waits is due, if none of its kind ends before; nil while no more may begin, as the next that ends says so. */
    public var due: ContinuousClock.Instant? {
        running.count < atOnce ? later.lazy.filter { !running.contains($0.key) }.map(\.value.at).min() : nil
    }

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

    /* It isn't on this phone. */
    public mutating func isAway(_ key: Key) {
        running.remove(key)
        if !fetching { away.insert(key) }
    }

    /* The network is back: whatever waits is due. */
    public mutating func again() { later = [:] }

    /* Another session's: what is on its way is nobody's any more. */
    public mutating func forget() { (wanted, running, later, away) = ([], [], [:], []) }
}

/*
 * Which of the timeline's decoded pictures stay: about three screens of them, those asked for last, and always the ones on the
 * screen and just beside it. Let go of, those would be fetched at once again, in the place of others, without end.
 */
public struct PhotosHeld<Key: Hashable & Sendable>: Sendable {
    private var turns = LastAsked<Key>(limit: 60)
    private var shown: Set<Key> = []
    private var near: Set<Key> = []

    public init() {}

    /*
     * In place of what was on the screen, and beside it, before. Three screens of what is there now, at least `fewest`: of
     * hundreds of small ones that many large ones would be too much.
     */
    public mutating func show(_ keys: [Key], beside: [Key], fewest: Int) {
        (shown, near) = (Set(keys), Set(beside))
        turns.limit = max(fewest, 3 * keys.count)
        for key in keys where turns.counts(key) { turns.ask(key) }
    }

    /* One came: what goes for it. */
    public mutating func came(_ key: Key) -> Set<Key> {
        turns.ask(key)
        return keep(shown.union(near), of: turns.land(key).gone)
    }

    /* The phone is short of memory: all that goes. */
    public mutating func onlyShown() -> Set<Key> { keep(shown, of: turns.allBut(0)) }

    /* Nothing is on the screen any more: they go in their turn. */
    public mutating func hide() { (shown, near) = ([], []) }

    private mutating func keep(_ wanted: Set<Key>, of gone: Set<Key>) -> Set<Key> {
        for key in gone.intersection(wanted) { turns.ask(key) }
        return gone.subtracting(wanted)
    }
}
