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

    /* Those that stay until they are read, on screen or covered. */
    public var unread: [Notice] { covered + (stays ? [current].compactMap { $0 } : []) }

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

    /* Those that aren't true any more, wherever they are, as one that went: the latest of them is returned. */
    public mutating func withdraw(_ untrue: (Notice) -> Bool) -> Notice? {
        var latest = covered.last(where: untrue)
        covered.removeAll(where: untrue)
        if let current, untrue(current) {
            latest = current
            end(current.id)
        }
        return latest
    }

    /* The account went from the screens, and what was said of it with it; of what is unread, `kept` stays. */
    public mutating func clear(kept: (Notice) -> Bool = { _ in false }) {
        let left = unread.filter(kept)
        self = NoticeStack()
        left.forEach { show($0, stays: true) }
    }
}
