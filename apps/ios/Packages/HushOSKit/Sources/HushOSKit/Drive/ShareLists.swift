import Foundation

/*
 * Lists of what is shared with this account, as they are asked for. They count in that order (Vault.listShares), not in the one
 * they are answered in: a list a later one overtook is dropped, its failure too. Each that counts is settled to its end (what an
 * ended share left on this phone goes), whoever asked for it and whether or not they wait. A newer one waits for that and is
 * taken right after; of several waiting, only the newest. So settling asks the network nothing (ShareQuestions).
 */
@MainActor
public final class ShareLists<List: Sendable> {
    /* The list that counts now, by its number; 0 before the first. */
    public private(set) var seen = 0
    /* The newest one answered: the one that counts, or one that waits. */
    private(set) var newest: (number: Int, list: List)?
    private var held = 0
    private var waiting: [CheckedContinuation<Void, Never>] = []

    public init() {}

    /*
     * `ask` answers nil when its session ended; `stands`, whether it still hasn't once the list's turn came. `show` draws the
     * list, and `settle` begins once it is drawn. Nil for a list that doesn't count; else its settling, which goes on by itself.
     */
    public func list(_ ask: () async throws -> (number: Int, list: List)?, stands: () -> Bool = { true }, show: (Int, List) -> Void,
                     settle: @escaping @MainActor (Int, List) async -> Void) async throws -> Task<Void, Never>? {
        let before = newest?.number ?? 0
        let found: (number: Int, list: List)?
        do { found = try await ask() } catch {
            if newest?.number ?? 0 > before { return nil }
            throw error
        }
        guard let found, found.number > newest?.number ?? 0 else { return nil }
        newest = found
        while held > 0 { await withCheckedContinuation { waiting.append($0) } }
        guard newest?.number == found.number, seen < found.number, stands() else { return nil }
        seen = found.number
        show(found.number, found.list)
        held += 1
        return Task {
            defer { release() }
            await settle(found.number, found.list)
        }
    }

    /* What the server said ended goes from this phone (ShareQuestions): the next list waits for that too. */
    public func clearing(_ clear: () async -> Void) async {
        held += 1
        defer { release() }
        await clear()
    }

    private func release() {
        held -= 1
        guard held == 0 else { return }
        let resumed = waiting
        waiting = []
        for list in resumed { list.resume() }
    }
}

/*
 * What a list of the shares leaves open: whether anything still reaches an item that no listed share is known to hold, while
 * its drive shares something else. Only the server knows. No list waits for its answer, and none that comes meanwhile ends the
 * question: it goes on until its requests are answered or give up. It is asked again when its owner shared something more since,
 * which may be a folder above the item; the answer was about before that.
 */
@MainActor
public final class ShareQuestions {
    private struct Asked: Hashable { let item: NodeRef; let open: Bool }
    @MainActor private final class Question {
        let shares: Set<String>
        var answered = false
        private(set) var answer: Task<SharedEnd?, Never>!
        init(shares: Set<String>, ask: @escaping @Sendable () async -> SharedEnd?) {
            self.shares = shares
            answer = Task { [weak self] in
                let end = await ask()
                self?.answered = true
                return end
            }
        }
    }
    private var shares: [String: Set<String>] = [:]
    private var asked: [Asked: Question] = [:]

    public init() {}

    /* The shares just listed, each by its drive: what the server answered before is asked again, what it hasn't yet isn't. */
    public func listed(_ list: [(drive: String, share: String)]) {
        shares = list.reduce(into: [:]) { $0[$1.drive.lowercased(), default: []].insert($1.share) }
        asked = asked.filter { !$0.value.answered }
    }

    /*
     * How `item` stopped being shared, by the shares as last listed and the server's answer; nil while it doesn't say so. Asked
     * once for each list. `open`: asked of what is on screen, which a kept copy's question doesn't answer (the Trash).
     */
    public func end(of item: NodeRef, open: Bool = true, ask: @escaping @Sendable () async -> SharedEnd?) async -> SharedEnd? {
        let key = Asked(item: item, open: open)
        while let now = shares[item.workspaceId] {
            let question: Question
            if let known = asked[key], known.shares.isSuperset(of: now) { question = known } else {
                question = Question(shares: now, ask: ask)
                asked[key] = question
            }
            guard let end = await question.answer.value else { return nil }
            if question.shares.isSuperset(of: shares[item.workspaceId] ?? []) { return end }
        }
        return .gone
    }

    private struct Waiting { let item: NodeRef; let ask: @Sendable () async -> SharedEnd?; let ended: @MainActor () async -> Void }
    private var queue: [Waiting] = []
    private var queued: Set<NodeRef> = []
    private var askers = 0

    /* The same for what is kept, a few at a time and each of `items` once until it is answered: `ended` for each that is gone. */
    public func ask(about items: [NodeRef], _ ask: @escaping @Sendable (NodeRef) async -> SharedEnd?, ended: @escaping @MainActor (NodeRef) async -> Void) {
        for item in items where queued.insert(item).inserted {
            queue.append(Waiting(item: item, ask: { await ask(item) }, ended: { await ended(item) }))
        }
        for _ in 0 ..< min(4 - askers, queue.count) {
            askers += 1
            Task {
                while !queue.isEmpty {
                    let next = queue.removeFirst()
                    let end = await self.end(of: next.item, open: false, ask: next.ask)
                    queued.remove(next.item)
                    if end == .gone { await next.ended() }
                }
                askers -= 1
            }
        }
    }
}
