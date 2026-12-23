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
    private(set) var newest: (number: Int, list: List, ask: Int)?
    private var asks = 0
    private var held = 0
    private var waiting: [CheckedContinuation<Void, Never>] = []

    public init() {}

    /*
     * `ask` answers nil when its session ended; `stands`, whether it still hasn't once the list's turn came. `heard` has the
     * list as it arrives, though it waits: what the server said before it is compared with it (ShareQuestions). `show` draws
     * it, and `settle` begins once it is drawn. Nil for a list that doesn't count; else its settling, which goes on by itself.
     */
    public func list(_ ask: () async throws -> (number: Int, list: List)?, stands: () -> Bool = { true }, heard: (List) -> Void = { _ in }, show: (Int, List) -> Void,
                     settle: @escaping @MainActor (Int, List) async -> Void) async throws -> Task<Void, Never>? {
        asks += 1
        let mine = asks
        let found: (number: Int, list: List)?
        do { found = try await ask() } catch {
            // Only one asked for later has said more than this failure does.
            if newest?.ask ?? 0 > mine { return nil }
            throw error
        }
        guard let found, found.number > newest?.number ?? 0 else { return nil }
        newest = (found.number, found.list, mine)
        if stands() { heard(found.list) }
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
 * What of the shares was on this phone at some moment: the very files and folders kept (kept anew, one is another: Offline.Entry
 * and KeptFolder say when), and the copies made by opening something.
 */
public struct SharesHere: Sendable {
    public let files: Set<Offline.Entry>
    public let folders: Set<Offline.KeptFolder>
    public let copies: Set<NodeRef>
    public init(files: Set<Offline.Entry> = [], folders: Set<Offline.KeptFolder> = [], copies: Set<NodeRef> = []) { (self.files, self.folders, self.copies) = (files, folders, copies) }

    /* Of what is kept, `item` itself. A file kept with its folder is that folder's to keep or lose. */
    public func only(_ item: NodeRef) -> SharesHere {
        let at = Offline.KeptID(id: item.nodeId, workspaceId: item.workspaceId)
        return SharesHere(files: files.filter { $0.folderId == nil && $0.keptID == at }, folders: folders.filter { $0.keptID == at })
    }
}

/*
 * What a list of the shares leaves open: whether anything still reaches an item that no listed share is known to hold, while
 * its drive shares something else. Only the server knows. No list waits for its answer, and none that comes meanwhile ends the
 * question: it goes on until its requests are answered or give up. It is asked again when its owner shared something more since,
 * which may be a folder above the item; the answer was about before that. Each answer comes with what was here before the
 * request that decided it, the only things it may take from this phone.
 */
@MainActor
public final class ShareQuestions {
    private struct Asked: Hashable { let item: NodeRef; let open: Bool }
    @MainActor private final class Question {
        let shares: Set<String>
        let here: SharesHere
        var answered = false
        private(set) var answer: Task<SharedEnd?, Never>!
        init(shares: Set<String>, here: SharesHere, ask: @escaping @Sendable () async -> SharedEnd?) {
            (self.shares, self.here) = (shares, here)
            answer = Task { [weak self] in
                let end = await ask()
                self?.answered = true
                return end
            }
        }
    }
    /* Of the newest list, by drive. */
    public private(set) var shares: [String: Set<String>] = [:]
    /* What was here before they were asked for; nil until they are listed. */
    private var here: SharesHere?
    private var asked: [Asked: Question] = [:]
    /* What nothing shares any more, each with when that was found and what its owner shared then. */
    private var gone: [NodeRef: (at: ContinuousClock.Instant, among: Set<String>)] = [:]
    /* Moved on by each new session. */
    private var round = 0

    public init() {}

    /* Another session: it begins with no question, waits for none of the last one's, and none of those still waiting is asked. */
    public func reset() {
        (shares, here, asked, gone) = ([:], nil, [:], [:])
        (queue, queued, askers, round) = ([], [], 0, round + 1)
    }

    /*
     * The shares as a list arrives, each by its drive, and what was here before they were asked for: what the server answered
     * before is asked again, what it hasn't yet isn't. As it arrives, not as it is drawn: an answer from before a share in it
     * would take what that holds.
     */
    public func listed(_ list: [(drive: String, share: String)], here: SharesHere) {
        self.here = here
        shares = list.reduce(into: [:]) { $0[$1.drive.lowercased(), default: []].insert($1.share) }
        asked = asked.filter { !$0.value.answered }
    }

    /*
     * How `item` stopped being shared, by the shares as last listed and the server's answer; nil while it doesn't say so. Asked
     * once for each list. `open`: asked of what is on screen, which a kept copy's question doesn't answer (the Trash). `now`:
     * what is here, read as a question begins; whoever joins one gets what was here then.
     */
    public func end(of item: NodeRef, open: Bool = true, now: @MainActor () -> SharesHere, ask: @escaping @Sendable () async -> SharedEnd?) async -> (end: SharedEnd, here: SharesHere)? {
        let (key, mine) = (Asked(item: item, open: open), round)
        while let listed = shares[item.workspaceId] {
            let question: Question
            if let known = asked[key], known.shares.isSuperset(of: listed) { question = known } else {
                question = Question(shares: listed, here: now(), ask: ask)
                asked[key] = question
            }
            guard let end = await question.answer.value, round == mine else { return nil }
            if question.shares.isSuperset(of: shares[item.workspaceId] ?? []) { return (end, question.here) }
        }
        return here.map { (.gone, $0) }
    }

    /*
     * Nothing shares these any more, whoever found it out: what shows one closes, though its own question goes unanswered. Until
     * their owner shares something more than `among`, which may be a folder above them.
     */
    public func ended(_ items: Set<NodeRef>, among: [String: Set<String>]) { for item in items { gone[item] = (.now, among[item.workspaceId] ?? []) } }
    /* `since`: when what shows it was opened. What was found before that is no word about it: the item may be back in its folder. */
    public func isGone(_ item: NodeRef, since: ContinuousClock.Instant) -> Bool {
        guard let found = gone[item], found.at > since else { return false }
        return found.among.isSuperset(of: shares[item.workspaceId] ?? [])
    }

    private struct Waiting { let item: NodeRef; let here: SharesHere; let ask: @Sendable () async -> SharedEnd?; let ended: @MainActor (SharesHere) async -> Void }
    private var queue: [Waiting] = []
    private var queued: Set<NodeRef> = []
    private var askers = 0

    /*
     * The same for what is kept, a few at a time and each of `items` once until it is answered: `ended` for each that is gone, with
     * what was here before it was asked about, `here` for one that is asked about now.
     */
    public func ask(about items: [NodeRef], here: SharesHere, _ ask: @escaping @Sendable (NodeRef) async -> SharedEnd?, ended: @escaping @MainActor (NodeRef, SharesHere) async -> Void) {
        for item in items where queued.insert(item).inserted {
            queue.append(Waiting(item: item, here: here, ask: { await ask(item) }, ended: { await ended(item, $0) }))
        }
        for _ in 0 ..< min(4 - askers, queue.count) {
            askers += 1
            Task { [mine = round] in
                while round == mine, !queue.isEmpty {
                    let next = queue.removeFirst()
                    let found = await self.end(of: next.item, open: false, now: { next.here }, ask: next.ask)
                    guard round == mine else { return }
                    queued.remove(next.item)
                    if let found, found.end == .gone { await next.ended(found.here) }
                }
                if round == mine { askers -= 1 }
            }
        }
    }
}
