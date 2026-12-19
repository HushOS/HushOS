import Foundation

/*
 * Which notice is on screen. One that stays until it is read (someone may still have access, keys that haven't changed) is
 * covered by a later one, never replaced by it: it is back once that one goes.
 */
public struct NoticeStack<Notice: Identifiable> {
    public private(set) var current: Notice?
    private var stays = false
    /* Covered, the latest last. */
    private var covered: [Notice] = []

    public init() {}

    public mutating func show(_ notice: Notice, stays: Bool) {
        if let current, self.stays { covered.append(current) }
        (current, self.stays) = (notice, stays)
    }

    /* `id` was read, or its time is over: nothing when another is on screen by then. */
    public mutating func end(_ id: Notice.ID) {
        guard current?.id == id else { return }
        current = covered.popLast()
        stays = current != nil
    }

    /* The account went from the screens, and what was said of it with it. */
    public mutating func clear() { self = NoticeStack() }
}
