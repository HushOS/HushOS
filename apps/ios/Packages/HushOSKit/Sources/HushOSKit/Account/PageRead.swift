/*
 * What a page of Settings has read of the account. Only the newest question decides, for what is shown, for what went
 * wrong and for the way to try again alike: an older one was asked before whatever made the page ask again, so what it
 * brings is dropped before anything is written. And from the moment a change may have been made, what was read before it
 * is out of sight, until a question asked since is answered.
 */
public struct PageRead<Value: Sendable>: Sendable {
    /* As last read, changed since or not. What a page offers is `current`. */
    public private(set) var value: Value?
    /* Why the newest question got no answer, until one does. */
    public private(set) var problem: String?
    private var asked = 0
    private var stale = false

    public init() {}

    /* A question begins. `changed`: what the account has may have changed, and this one asks what it is now. */
    public mutating func ask(changed: Bool = false) -> Int {
        if changed { stale = true }
        asked += 1
        return asked
    }

    public func decides(_ question: Int) -> Bool { question == asked }

    /* False, with nothing written, for a question that another followed. */
    @discardableResult
    public mutating func answer(_ value: Value, to question: Int) -> Bool {
        guard decides(question) else { return false }
        (self.value, problem, stale) = (value, nil, false)
        return true
    }

    public mutating func fail(_ words: String, to question: Int) {
        if decides(question) { problem = words }
    }

    /* What stands: nothing while it is read after a change, or couldn't be read. */
    public var current: Value? { problem == nil && !stale ? value : nil }
    /* Nothing to show and nothing to say yet: its wait. */
    public var reading: Bool { problem == nil && (stale || value == nil) }
}
