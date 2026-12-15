import Foundation
import Testing
@testable import HushOSKit

/*
 * The app's account check, asked when the app comes back on screen, when a session's end names one no longer stored, and when
 * Files replaced the session while the launch's question was out: one run at a time, and one more after it for whatever asked
 * meanwhile.
 */
@Suite struct OneAtATimeTests {
    @MainActor final class Runs {
        var started = 0
        var inside = 0
        var most = 0
        var hold: CheckedContinuation<Void, Never>?
    }

    /*
     * Three asks while the first run waits (on the server, as `.adopt` does): they never run beside it, and together they
     * cost one more run after it, which every caller waits for. Fails if two runs overlap (each forgot the last session, and
     * one installed a vault the other had ended), or if an ask meanwhile is dropped (what it saw changed is never looked at).
     */
    @Test @MainActor func asksWhileOneRunsShareOneMoreRunAfterIt() async {
        let runs = Runs()
        let checks = OneAtATime {
            runs.started += 1
            runs.inside += 1
            runs.most = max(runs.most, runs.inside)
            if runs.started == 1 { await withCheckedContinuation { runs.hold = $0 } }
            runs.inside -= 1
        }
        let first = Task { await checks.run() }
        while runs.hold == nil { await Task.yield() }
        let later = (0 ..< 3).map { _ in Task { await checks.run() } }
        for _ in 0 ..< 50 { await Task.yield() }
        #expect(runs.started == 1, "ran beside the one still out")
        runs.hold?.resume()
        await first.value
        for ask in later { await ask.value }
        #expect(runs.started == 2 && runs.most == 1)
        // Nothing out any more: the next ask is a run of its own.
        await checks.run()
        #expect(runs.started == 3)
    }
}
