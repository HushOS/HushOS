import Foundation
import Testing
@testable import HushOSKit

/* What each family check asks for, one pass per family at a time (FamilyPasses). */
@MainActor
struct FamilyPassesTests {
    /* Passes as they start, each held until let go, and whether the session that asks still stands. */
    @MainActor
    final class Held {
        let passes = FamilyPasses()
        var signedIn = "first"
        private(set) var ran: [String] = []
        private var waiting: [String: CheckedContinuation<Void, Never>] = [:]

        func ask(_ name: String, family: String = "lindqvist", session: String = "first") {
            passes.ask(family, while: { self.signedIn == session }) {
                self.ran.append(name)
                await withCheckedContinuation { self.waiting[name] = $0 }
            }
        }

        /* Ends pass `name`, once it has started. */
        func end(_ name: String) async throws {
            try await settle { self.waiting[name] != nil }
            waiting.removeValue(forKey: name)?.resume()
        }

        func settle(_ condition: () -> Bool) async throws {
            for _ in 0 ..< 500 where !condition() { try await Task.sleep(for: .milliseconds(10)) }
            try #require(condition(), "ran: \(ran)")
        }

        /* Long enough for anything left to start. */
        func quiet() async throws { for _ in 0 ..< 20 { await Task.yield(); try await Task.sleep(for: .milliseconds(5)) } }
    }

    /*
     * Checks that end while a pass still reads (a share just ended, a member list that moved): the latest of them runs
     * once the pass ends, and only once; another family's waits for nothing. Fails if what came meanwhile is dropped
     * until the next check, runs beside the pass, or runs for each check that asked.
     */
    @Test func theLatestAskedForMeanwhileRunsOnceAfterThePass() async throws {
        let held = Held()
        held.ask("one")
        try await held.settle { held.ran == ["one"] }
        held.ask("two")
        held.ask("three")
        held.ask("other", family: "okafor")
        try await held.settle { held.ran.contains("other") }
        try await held.quiet()
        #expect(held.ran == ["one", "other"])
        try await held.end("one")
        try await held.end("three")
        try await held.quiet()
        #expect(held.ran == ["one", "other", "three"])
        // Nothing left over: the next check's starts at once.
        held.ask("four")
        try await held.settle { held.ran.last == "four" }
        try await held.end("four")
        try await held.end("other")
    }

    /* Signed out while a pass runs: what waited never starts, nor what is asked late. Fails if it runs for a session that ended. */
    @Test func nothingStartsOnceTheSessionEnded() async throws {
        let held = Held()
        held.ask("one")
        try await held.settle { held.ran == ["one"] }
        held.ask("two")
        held.signedIn = "nobody"
        held.ask("late")
        try await held.end("one")
        try await held.quiet()
        #expect(held.ran == ["one"])
    }

    /*
     * Another session in while the first one's pass still winds down: its pass starts at once, and the first one's end
     * neither runs what the first had waiting nor frees the family for a second pass beside it. Fails on either.
     */
    @Test func theNextSessionsPassWaitsForNothingOfTheLast() async throws {
        let held = Held()
        held.ask("old")
        try await held.settle { held.ran == ["old"] }
        held.ask("old waiting")
        held.signedIn = "second"
        held.ask("new", session: "second")
        try await held.settle { held.ran == ["old", "new"] }
        held.ask("new waiting", session: "second")
        try await held.end("old")
        try await held.quiet()
        #expect(held.ran == ["old", "new"])
        try await held.end("new")
        try await held.end("new waiting")
        try await held.quiet()
        #expect(held.ran == ["old", "new", "new waiting"])
    }
}
