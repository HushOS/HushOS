/*
 * What was asked for last, so what is held for a list as it scrolls (its decrypted pictures) has a limit: past it, those not
 * asked for the longest go. They are read from the phone again when their row comes back.
 *
 * What is drawn asks again once some went, so the limit is well over what one screen shows, some 650 at the very most (tiles on
 * a large display): under that, those let go of would be asked for at once, in the place of others on the same screen, without end.
 */
public struct LastAsked<Key: Hashable & Sendable>: Sendable {
    public var limit: Int
    private var turns: [Key: Int] = [:]
    private var turn = 0

    public init(limit: Int = 1_000) { self.limit = limit }

    func counts(_ key: Key) -> Bool { turns[key] != nil }

    public mutating func ask(_ key: Key) {
        turn += 1
        turns[key] = turn
    }

    /*
     * What was asked for is here, or won't be: whether it is still wanted, and what goes now that there are more than the limit, down to three
     * quarters of it, so not one at every row. Said at every end, also where no picture came: what is asked for is counted until then. Only what is wanted may be held: nothing else is ever let go of.
     */
    public mutating func land(_ key: Key) -> (wanted: Bool, gone: Set<Key>) {
        let gone = turns.count > limit ? allBut(limit / 4 * 3) : []
        return (turns[key] != nil, gone)
    }

    /* All but the `count` asked for last, to let go of. */
    public mutating func allBut(_ count: Int) -> Set<Key> {
        let gone = Set(turns.sorted { $0.value < $1.value }.prefix(max(0, turns.count - count)).map(\.key))
        for key in gone { turns[key] = nil }
        return gone
    }
}
