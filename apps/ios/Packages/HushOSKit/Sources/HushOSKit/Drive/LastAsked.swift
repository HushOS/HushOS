/*
 * What was asked for last, so what is held for a list as it scrolls (its decrypted pictures) has a limit: past it, those not
 * asked for the longest go. They are read from the phone again when their row comes back.
 */
public struct LastAsked<Key: Hashable & Sendable>: Sendable {
    public let limit: Int
    private var turns: [Key: Int] = [:]
    private var turn = 0

    public init(limit: Int) { self.limit = limit }

    public mutating func ask(_ key: Key) {
        turn += 1
        turns[key] = turn
    }

    /* Those to let go of, once there are more than the limit: down to three quarters of it, so not one at every row. Never one of `shown`. */
    public mutating func over(shown: Set<Key>) -> Set<Key> { turns.count > limit ? letGo(downTo: limit / 4 * 3, shown: shown) : [] }

    /* The system asks for memory: all but `shown`. */
    public mutating func all(but shown: Set<Key>) -> Set<Key> { letGo(downTo: 0, shown: shown) }

    private mutating func letGo(downTo count: Int, shown: Set<Key>) -> Set<Key> {
        let gone = Set(turns.sorted { $0.value < $1.value }.prefix(turns.count - count).map(\.key)).subtracting(shown)
        for key in gone { turns[key] = nil }
        return gone
    }
}
