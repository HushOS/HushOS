import Foundation
import Testing
@testable import HushOSKit

@Suite struct RetryPausesTests {
    /*
     * An upload got no answer and its slot is free again. Fails if a pass takes the same one straight away, if it holds another one
     * back, if it never comes round again (a clock set back too), or if a person's Retry waits.
     */
    @Test func anUploadWithNoAnswerWaitsItsTurnAlone() {
        var pauses = RetryPauses()
        let (one, other, now) = (UUID(), UUID(), Date(timeIntervalSince1970: 1_000_000))
        pauses.begin(one, now: now)
        #expect(pauses.holds(one, now: now) && pauses.holds(one, now: now + 29))
        #expect(!pauses.holds(other, now: now))
        #expect(!pauses.holds(one, now: now + 30))
        #expect(!pauses.holds(one, now: now - 3600))
        pauses.end(one)
        #expect(!pauses.holds(one, now: now))
    }
}
