import Foundation

/*
 * Items newest first, in the order of `Opened.byRecent`, put in order no further than they are asked for. Recent shows sixty
 * rows of a drive of tens of thousands, and what takes the time is comparing names, which decide among what changed in the
 * same moment: each is compared with the few that come next, and never all of them with each other.
 */
struct NewestFirst {
    let items: [Opened]
    /* All of them by their dates alone, and how far they were taken from there. */
    private let byDate: [(at: Int, when: Date)]
    private var taken = 0
    /* What is left of the moment being gone through, in no order. */
    private var together: [Int] = []
    private var when = Date.distantPast
    private var done: [(at: Int, when: Date)] = []
    /* As many as are put in order at first, and then more each time, since whoever goes on may need them all. */
    private let few: Int
    private var next: Int

    init(_ items: [Opened], few: Int) {
        self.items = items
        self.few = max(few, 1)
        next = self.few
        // Each date read once: a sort asks for it many times.
        byDate = items.enumerated().map { ($0.offset, $0.element.changed ?? .distantPast) }.sorted { $0.when > $1.when }
    }

    /* Where the `n`th is among `items`, and when it changed; nil past the last. */
    mutating func at(_ n: Int) -> (at: Int, when: Date)? {
        while done.count <= n { guard putInOrder() else { return nil } }
        return done[n]
    }

    private mutating func putInOrder() -> Bool {
        if together.isEmpty {
            guard taken < byDate.count else { return false }
            when = byDate[taken].when
            next = few
            while taken < byDate.count, byDate[taken].when == when {
                together.append(byDate[taken].at)
                taken += 1
            }
        }
        var first: [Int]
        if together.count <= 2 * next {
            first = together.sorted(by: isBefore)
            together = []
        } else {
            first = together.prefix(next).sorted(by: isBefore)
            var rest: [Int] = []
            for one in together.dropFirst(next) {
                guard isBefore(one, first[next - 1]) else { rest.append(one); continue }
                rest.append(first.removeLast())
                var (low, high) = (0, first.count)
                while low < high {
                    let middle = (low + high) / 2
                    if isBefore(first[middle], one) { low = middle + 1 } else { high = middle }
                }
                first.insert(one, at: low)
            }
            together = rest
            next *= 4
        }
        done += first.map { ($0, when) }
        return true
    }

    /* Among those of one moment. Two rows alike in everything (one id in two drives) stay as they came. */
    private func isBefore(_ a: Int, _ b: Int) -> Bool {
        if Opened.newer(items[a], at: when, than: items[b], at: when) { return true }
        return a < b && !Opened.newer(items[b], at: when, than: items[a], at: when)
    }
}
