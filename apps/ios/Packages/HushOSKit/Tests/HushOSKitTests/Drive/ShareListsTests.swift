import Foundation
import Testing
@testable import HushOSKit

/* Two lists of what is shared that overlap, each answered when the test says so. */
@MainActor
struct ShareListsTests {
    @MainActor private final class Answers {
        var waiting: [Int: CheckedContinuation<[String]?, Error>] = [:]
        var shown: [[String]] = []
        var settled: [[String]] = []
        func ask(_ list: Int) async throws -> [String]? { try await withCheckedThrowingContinuation { waiting[list] = $0 } }
        func isAsked(_ list: Int) async { while waiting[list] == nil { await Task.yield() } }
    }

    /*
     * The list asked for first is answered last, as the server had it before a share ended. Fails if it is drawn over the later
     * one, which had said so, or if its failure is told once the later one is on screen.
     */
    @Test(arguments: [Result<[String]?, Error>.success(["ended", "stays"]), .failure(URLError(.timedOut))])
    func aListALaterOneOvertookIsDropped(late: Result<[String]?, Error>) async throws {
        let (lists, answers) = (ShareLists<[String]>(), Answers())
        func list(_ number: Int) -> Task<Task<Void, Never>?, Error> {
            Task { try await lists.list { try await answers.ask(number) } show: { answers.shown.append($1) } settle: { answers.settled.append($1) } }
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
     * A list comes while the one before is being settled, asked for by something that only wanted the list (a rename, an editor's
     * check). The first settling stops at its next look, so the second's must go on. Fails if what ended is then never removed.
     */
    @Test func whatEndedIsSettledWhoeverAskedLast() async throws {
        let (lists, answers) = (ShareLists<[String]>(), Answers())
        var removed: [Int] = []
        let slow = Answers()
        func settle(_ seen: Int) async {
            if seen == 1 { _ = try? await slow.ask(1) }
            if lists.seen == seen { removed.append(seen) }
        }
        let first = try await lists.list { ["stays"] } show: { answers.shown.append($1) } settle: { seen, _ in await settle(seen) }
        await slow.isAsked(1)
        _ = try await lists.list { ["stays"] } show: { answers.shown.append($1) } settle: { seen, _ in await settle(seen) }
        slow.waiting[1]?.resume(returning: nil)
        await first?.value
        for _ in 0 ..< 1000 where removed.isEmpty { await Task.yield() }
        #expect(removed == [2])
    }

    /* The session ended while its list was on its way. Fails if it counts, and the next session's first list doesn't. */
    @Test func anEndedSessionsListCountsForNothing() async throws {
        let lists = ShareLists<[String]>()
        var shown: [[String]] = []
        let none = try await lists.list { nil } show: { shown.append($1) } settle: { _, _ in }
        #expect(none == nil && shown.isEmpty && lists.seen == 0)
        await (try await lists.list { ["mine"] } show: { shown.append($1) } settle: { _, _ in })?.value
        #expect(shown == [["mine"]])
    }
}
