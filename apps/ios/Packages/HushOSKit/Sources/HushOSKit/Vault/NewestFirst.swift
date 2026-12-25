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
    /* Past this, all that is left of a moment at once: putting one after the other in its place among many takes longer. */
    private static let many = 1_000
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
        let first: [Int]
        if next <= Self.many, together.count / 2 > next, let some = firstOnes(next) {
            (first, together) = some
            next *= 4
        } else {
            first = together.sorted(by: isBefore)
            together = []
        }
        done += first.map { ($0, when) }
        return true
    }

    /* The first `count` of those left, in order, and the rest in none. Nil where they come so that nearly each is before those found so far: all at once is quicker then. */
    private func firstOnes(_ count: Int) -> (first: [Int], rest: [Int])? {
        var first = together.prefix(count).sorted(by: isBefore)
        var rest: [Int] = []
        var found = 0
        for one in together.dropFirst(count) {
            guard isBefore(one, first[count - 1]) else { rest.append(one); continue }
            found += 1
            // In no order at all about 7 for each of 60 among 50,000.
            if found > 16 * count { return nil }
            rest.append(first.removeLast())
            var (low, high) = (0, first.count)
            while low < high {
                let middle = (low + high) / 2
                if isBefore(first[middle], one) { low = middle + 1 } else { high = middle }
            }
            first.insert(one, at: low)
        }
        return (first, rest)
    }

    /* Among those of one moment. Two rows alike in everything (one id in two drives) stay as they came. */
    private func isBefore(_ a: Int, _ b: Int) -> Bool {
        if Opened.newer(items[a], at: when, than: items[b], at: when) { return true }
        return a < b && !Opened.newer(items[b], at: when, than: items[a], at: when)
    }
}
