import Foundation
import Testing
@testable import HushOSKit

/* Where the Move picker goes from a folder found unavailable (`MoveRecovery`), as its `leaveUnavailable` asks. */
@Suite struct MoveRecoveryTests {
    /*
     * Items in someone's share S move within S only, and the crumbs there stop at S. S itself found unavailable stays said
     * (nothing above it the move can use); a folder in S whose row isn't known goes to S; with S not known either it stays.
     * One's own files go up the crumbs, then to Files, and Files stays. Fails if a share's recovery falls back to one's own
     * Files (the picker offered folders the move can't go to).
     */
    @Test func insideAShareTheRecoveryNeverLeavesTheShare() {
        #expect(MoveRecovery.from("s", trail: ["s"], filesRoot: "root", inShare: true, shareRoot: "s") == nil)
        #expect(MoveRecovery.from("x", trail: [], filesRoot: "root", inShare: true, shareRoot: "s") == "s")
        #expect(MoveRecovery.from("x", trail: [], filesRoot: "root", inShare: true, shareRoot: nil) == nil)
        #expect(MoveRecovery.from("y", trail: ["s", "x", "y"], filesRoot: "root", inShare: true, shareRoot: "s") == "x")

        #expect(MoveRecovery.from("y", trail: ["root", "x", "y"], filesRoot: "root", inShare: false, shareRoot: nil) == "x")
        #expect(MoveRecovery.from("y", trail: [], filesRoot: "root", inShare: false, shareRoot: nil) == "root")
        #expect(MoveRecovery.from("family", trail: ["root", "family"], filesRoot: "root", inShare: false, shareRoot: nil) == "root")
        #expect(MoveRecovery.from("root", trail: ["root"], filesRoot: "root", inShare: false, shareRoot: nil) == nil)
    }
}
