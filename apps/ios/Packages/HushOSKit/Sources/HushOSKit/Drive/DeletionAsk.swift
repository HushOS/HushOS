/*
 * The question before something is deleted for good, which first counts what goes with it. What it counted is what goes,
 * whatever is picked or listed since; and a count that comes back after another question began, or this one was let go of,
 * is nobody's.
 */
public struct DeletionAsk<What> {
    private var turn = 0
    private var counting = false
    /* What was counted. It stays while the question closes, so that its words don't change on the way out. */
    public private(set) var what: What?
    /* On screen. As it closes, a count that Try again has begun meanwhile goes on. */
    public var shown = false

    public init() {}

    /* Counting begins, with nothing on screen: the token its answer comes back with. */
    public mutating func begin() -> Int {
        letGo()
        counting = true
        return turn
    }

    /* What it was about changed: off the screen, and a count still on its way is nobody's. */
    public mutating func letGo() {
        (shown, counting) = (false, false)
        turn += 1
    }

    public mutating func counted(_ what: What, _ token: Int) {
        guard token == turn else { return }
        self.what = what
        (shown, counting) = (true, false)
    }

    /* There is nothing to ask after all. */
    public mutating func over(_ token: Int) { if token == turn { counting = false } }

    /* The question after one whose answer was refused: only while nothing else is being asked. False otherwise, and that is said some other way. */
    public mutating func follow(_ what: What) -> Bool {
        guard !shown, !counting else { return false }
        turn += 1
        self.what = what
        shown = true
        return true
    }
}
