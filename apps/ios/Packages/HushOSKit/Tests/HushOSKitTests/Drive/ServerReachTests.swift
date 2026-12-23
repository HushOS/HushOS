import Testing
@testable import HushOSKit

/* The offline line, as DriveStore.pull clears it (`ServerReach`). */
@Suite struct ServerReachTests {
    /*
     * The feed answers; while the sync does its other work, another request finds no network; then the sync ends. Fails if its
     * old answer takes the line away, or if no answer after that does.
     */
    @Test func aSyncThatEndsLateLeavesALaterOfflineLine() {
        var reach = ServerReach()
        reach.say(offline: true)
        let first = reach.losses
        reach.say(offline: true)
        reach.answered(at: first)
        #expect(reach.offline, "an answer from before the network went")
        reach.answered(at: reach.losses)
        #expect(!reach.offline)
    }
}
