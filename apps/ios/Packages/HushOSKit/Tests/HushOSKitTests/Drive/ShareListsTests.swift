import Foundation
import Testing
@testable import HushOSKit

/* Lists of what is shared that overlap, each answered when the test says so; its number is when it was asked for. */
@MainActor
struct ShareListsTests {
    @MainActor private final class Answers {
        var waiting: [Int: CheckedContinuation<[String]?, Error>] = [:]
        var shown: [[String]] = []
        var settled: [[String]] = []
        func ask(_ list: Int) async throws -> [String]? { try await withCheckedThrowingContinuation { waiting[list] = $0 } }
        func numbered(_ list: Int) async throws -> (number: Int, list: [String])? { try await ask(list).map { (list, $0) } }
        func isAsked(_ list: Int) async { while waiting[list] == nil { await Task.yield() } }
    }

    private func idle() async { for _ in 0 ..< 200 { await Task.yield() } }

    /*
     * The list asked for first is answered last, as the server had it before a share ended. Fails if it is drawn over the later
     * one, which had said so, or if its failure is told once the later one is on screen.
     */
    @Test(arguments: [Result<[String]?, Error>.success(["ended", "stays"]), .failure(URLError(.timedOut))])
    func aListALaterOneOvertookIsDropped(late: Result<[String]?, Error>) async throws {
        let (lists, answers) = (ShareLists<[String]>(), Answers())
        func list(_ number: Int) -> Task<Task<Void, Never>?, Error> {
            Task { try await lists.list { try await answers.numbered(number) } show: { answers.shown.append($1) } settle: { answers.settled.append($1) } }
        }
        let first = list(1)
        await answers.isAsked(1)
        let second = list(2)
        await answers.isAsked(2)
        answers.waiting[2]?.resume(returning: ["stays"])
        await (try await second.value)?.value
        answers.waiting[1]?.resume(with: late)
        #expect(try await first.value == nil)
        #expect(answers.shown == [["stays"]])
        #expect(answers.settled == [["stays"]])
        #expect(lists.seen == 2)
    }

    /*
     * Lists come faster than the clearing up after one of them. Fails if a newer one ends it, so that what ended is never
     * removed; if one is taken before it is over; or if each of those that waited is, instead of the newest alone.
     */
    @Test func theClearingUpGetsToItsEndThoughListsComeFaster() async throws {
        let (lists, answers, slow) = (ShareLists<[String]>(), Answers(), Answers())
        func list(_ number: Int) -> Task<Task<Void, Never>?, Error> {
            Task {
                try await lists.list { (number, ["\(number)"]) } show: { answers.shown.append($1) } settle: { seen, found in
                    if seen == 1 { _ = try? await slow.ask(1) }
                    if lists.seen == seen { answers.settled.append(found) }
                }
            }
        }
        let first = try await list(1).value
        await slow.isAsked(1)
        let later = [list(2), list(3), list(4)]
        await idle()
        #expect(answers.shown == [["1"]])
        #expect(lists.newest?.number == 4)
        slow.waiting[1]?.resume(returning: nil)
        await first?.value
        for one in later { await (try await one.value)?.value }
        #expect(answers.shown == [["1"], ["4"]])
        #expect(answers.settled == [["1"], ["4"]])
    }

    /* What the server said ended is being removed as the next list comes. Fails if that is drawn meanwhile, and may have it again. */
    @Test func aListWaitsForWhatIsBeingRemoved() async throws {
        let (lists, answers, slow) = (ShareLists<[String]>(), Answers(), Answers())
        await (try await lists.list { (1, ["1"]) } show: { answers.shown.append($1) } settle: { _, _ in })?.value
        var removedBy: Int?
        let removal = Task { await lists.clearing { _ = try? await slow.ask(1); removedBy = lists.seen } }
        await slow.isAsked(1)
        let next = Task { try await lists.list { (2, ["2"]) } show: { answers.shown.append($1) } settle: { _, _ in } }
        await idle()
        #expect(answers.shown == [["1"]])
        slow.waiting[1]?.resume(returning: nil)
        await removal.value
        await (try await next.value)?.value
        #expect(removedBy == 1)
        #expect(answers.shown == [["1"], ["2"]])
    }

    /* The session ended while its list was on its way, or while it waited. Fails if it counts, and the next session's first list doesn't. */
    @Test func anEndedSessionsListCountsForNothing() async throws {
        let lists = ShareLists<[String]>()
        var shown: [[String]] = []
        let none = try await lists.list { nil } show: { shown.append($1) } settle: { _, _ in }
        #expect(none == nil && shown.isEmpty && lists.seen == 0)
        let gone = try await lists.list { (1, ["theirs"]) } stands: { false } show: { shown.append($1) } settle: { _, _ in }
        #expect(gone == nil && shown.isEmpty && lists.seen == 0)
        await (try await lists.list { (2, ["mine"]) } show: { shown.append($1) } settle: { _, _ in })?.value
        #expect(shown == [["mine"]])
    }

    // MARK: What a list leaves open

    private func at(_ node: String, in drive: String = "sam") -> NodeRef { NodeRef(workspaceId: drive, nodeId: node) }
    /* Each question of the server waits until the test answers it; its number is when it was asked. */
    @MainActor private final class Server {
        var waiting: [Int: CheckedContinuation<SharedEnd?, Never>] = [:]
        private(set) var asked = 0
        func ask() async -> SharedEnd? { asked += 1; let number = asked; return await withCheckedContinuation { waiting[number] = $0 } }
        func isAsked(_ number: Int) async {
            for _ in 0 ..< 10_000 where waiting[number] == nil { await Task.yield() }
            if waiting[number] == nil { Issue.record("question \(number) never came") }
        }
        func answer(_ number: Int, _ end: SharedEnd?) { waiting.removeValue(forKey: number)?.resume(returning: end) }
    }

    /*
     * The server takes longer to answer than the shares are listed again. Fails if a list begins the question anew, so that
     * what ended never closes; or if an answer still counts for a later list than the one it was found out in.
     */
    @Test func aSlowAnswerCountsThoughListsComeFaster() async throws {
        let (questions, server) = (ShareQuestions(), Server())
        questions.listed([("Sam", "other")])
        let looks = [Task { await questions.end(of: at("folder")) { await server.ask() } }]
        await server.isAsked(1)
        questions.listed([("sam", "other")])
        questions.listed([("sam", "other"), ("ada", "new")])
        let again = Task { await questions.end(of: at("folder")) { await server.ask() } }
        await idle()
        #expect(server.asked == 1)
        server.answer(1, .gone)
        await idle()
        server.answer(2, nil)
        for look in looks + [again] { #expect(await look.value?.end == .gone) }
        questions.listed([("sam", "other")])
        let later = Task { await questions.end(of: at("folder")) { await server.ask() } }
        await idle()
        #expect(server.asked == 2)
        server.answer(server.asked, nil)
        #expect(await later.value?.end == nil)
    }

    /*
     * While the server is asked, Sam shares something more, which may be the folder above. Fails if the late "gone", from
     * before that, counts.
     */
    @Test func anAnswerFromBeforeANewShareChangesNothing() async throws {
        let (questions, server) = (ShareQuestions(), Server())
        questions.listed([("sam", "other")])
        let look = Task { await questions.end(of: at("folder")) { await server.ask() } }
        await server.isAsked(1)
        questions.listed([("sam", "other"), ("sam", "above")])
        server.answer(1, .gone)
        await server.isAsked(2)
        server.answer(2, nil)
        #expect(await look.value?.end == nil)
    }

    /*
     * One question never comes back. Fails if anything waits for it: the next list, the end of another kept file, or the same
     * item's once Sam shares nothing at all, which needs no answer.
     */
    @Test func aQuestionThatNeverComesBackHoldsNothingUp() async throws {
        let (lists, questions, stuck) = (ShareLists<[String]>(), ShareQuestions(), Server())
        var (shown, removed): ([[String]], [NodeRef]) = ([], [])
        func list(_ number: Int, _ shares: [String]) async throws {
            await (try await lists.list { (number, shares) } show: {
                shown.append($1)
                questions.listed($1.map { ("sam", $0) })
            } settle: { _, _ in
                questions.ask(about: [at("stuck"), at("ended")]) { $0.nodeId == "stuck" ? await stuck.ask() : .gone } ended: { item, _ in
                    await lists.clearing { removed.append(item) }
                }
            })?.value
        }
        try await list(1, ["other"])
        await stuck.isAsked(1)
        await idle()
        #expect(removed.first == at("ended"))
        try await list(2, ["other", "new"])
        #expect(shown == [["other"], ["other", "new"]])
        try await list(3, [])
        #expect(shown.last == [])
        #expect(await questions.end(of: at("stuck"), open: false) { await stuck.ask() }?.end == .gone)
        #expect(!removed.contains(at("stuck")) && stuck.asked == 1)
        stuck.answer(1, nil)
    }
}

/* Where what was on this phone doesn't matter. */
private extension ShareQuestions {
    func listed(_ list: [(drive: String, share: String)]) { listed(list, here: SharesHere()) }
    func end(of item: NodeRef, open: Bool = true, ask: @escaping @Sendable () async -> SharedEnd?) async -> (end: SharedEnd, here: SharesHere)? {
        await end(of: item, open: open, now: { SharesHere() }, ask: ask)
    }
    func ask(about items: [NodeRef], _ ask: @escaping @Sendable (NodeRef) async -> SharedEnd?, ended: @escaping @MainActor (NodeRef, SharesHere) async -> Void) {
        self.ask(about: items, here: SharesHere(), ask, ended: ended)
    }
}
