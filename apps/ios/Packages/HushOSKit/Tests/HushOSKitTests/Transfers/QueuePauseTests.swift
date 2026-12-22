import Foundation
import Testing
@testable import HushOSKit

/* What the transfer queue does while the server no longer serves this version of the app (QueuePause). */
@Suite struct QueuePauseTests {
    static let maya = AccountOwner(userId: "maya", origin: "https://drive.test")
    static let elsewhere = AccountOwner(userId: "maya", origin: "https://other.test")
    static let refusal = DriveAPIError.server(426, AppUpdate.words)

    /*
     * One upload is refused for the app's version while another is sending, and then a part of that one fails, for
     * whatever reason and however often. Fails if anything but waiting follows: giving up deletes the sealed parts, which
     * may be the only copy of the file, and starting again sends what no one will take.
     */
    @Test func aPartFailingAfterAnotherUploadWasRefusedKeepsEverything() {
        var pause = QueuePause()
        #expect(pause.failure(Self.refusal, of: Self.maya, signedIn: Self.maya) == .waits)
        #expect(pause.words == AppUpdate.words)
        for status in [0, 403, 404, 500] {
            #expect(pause.part(status: status, failures: 1) == .waits)
            #expect(pause.part(status: status, failures: 31) == .waits)
            // An upload's part too: it asks the server for no new address, whether or not another waits for one.
            for looking in [false, true] { #expect(pause.part(status: status, failures: 1, looking: looking) == .waits) }
        }
        #expect(pause.failure(DriveAPIError.server(500, "Storage kept refusing."), of: Self.maya, signedIn: Self.maya) == .waits)
        #expect(pause.words == AppUpdate.words)
    }

    /* Served again: a failure is one again. Fails if the queue then waits for ever, or gives up a try early or late. */
    @Test func onceServedAgainAFailureCounts() {
        var pause = QueuePause()
        _ = pause.failure(Self.refusal, of: Self.maya, signedIn: Self.maya)
        pause.end()
        #expect(pause.words == nil)
        #expect(pause.failure(DriveAPIError.server(500, "No."), of: Self.maya, signedIn: Self.maya) == .goesByError)
        #expect(pause.part(status: 403, failures: 31) == .signAgain)
        guard case .again(let delay) = pause.part(status: 500, failures: 30) else { Issue.record("given up early"); return }
        #expect(delay > 0)
        #expect(pause.part(status: 500, failures: 31) == .givesUp)
    }

    /*
     * The person signs out, or moves to another server, with a request out; its 426 lands afterwards. Fails if it pauses
     * the account here now, which its server never refused, or if the late answer deletes the transfer's files.
     */
    @Test func aRefusalOfAnAccountThatLeftPausesNobodyElse() {
        for signedIn in [Self.elsewhere, nil] {
            var pause = QueuePause()
            #expect(pause.failure(Self.refusal, of: Self.maya, signedIn: signedIn) == .waits)
            #expect(pause.words == nil)
        }
        var pause = QueuePause()
        _ = pause.failure(Self.refusal, of: Self.maya, signedIn: Self.maya)
        pause.end(unlessOf: Self.maya)
        #expect(pause.words == AppUpdate.words)
        pause.end(unlessOf: Self.elsewhere)
        #expect(pause.words == nil)
    }
}
