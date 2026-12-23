import Foundation
import Testing
@testable import HushOSKit

/*
 * Photos still on their way from iCloud when their owner signed out were queued as the next
 * account's: its transfers showed them, and one Retry put them into its drive.
 */
@MainActor
struct QueueSessionTests {
    private let picker = AccountOwner(userId: "0b1c6a52-6a0a-4d1c-8f0e-1f2d3c4b5a69", origin: "https://drive.example")
    private let next = AccountOwner(userId: "7d9e2f10-3b4c-4e5d-9a8b-0c1d2e3f4a5b", origin: "https://drive.example")

    private func copies() throws -> [URL] {
        try ["Sintra.jpg", "Porto.jpg"].map { name in
            let folder = FileManager.default.temporaryDirectory.appendingPathComponent("queue-session-\(UUID().uuidString)", isDirectory: true)
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            let copy = folder.appendingPathComponent(name)
            try Data(name.utf8).write(to: copy)
            return copy
        }
    }

    @Test func copiesReadyAfterTheSessionEndedGoNowhereAndLeaveThePhone() throws {
        let session = QueueSession(owner: picker)
        let ready = try copies()
        #expect(session.keeps(ready))
        #expect(ready.allSatisfy { FileManager.default.fileExists(atPath: $0.path) }, "copies of a session that stands were removed")
        session.end()
        #expect(!session.keeps(ready), "an ended session's files went on to the queue")
        #expect(ready.allSatisfy { !FileManager.default.fileExists(atPath: $0.path) }, "readable copies stayed after the sign-out")
    }

    /*
     * Fails if a photo still copying is lost because the server had asked its owner to sign in again (the drive is made anew,
     * the queue never cleared), or if one of the last account's still comes in beside the next one's.
     */
    @Test func aSessionGoesOnForItsAccountAloneAndNeverAfterItsEnd() {
        let first = QueueSession.of(picker, after: nil)
        #expect(QueueSession.of(picker, after: first) === first)
        #expect(first.stands, "the same account's next drive ended what was picked before")
        let other = QueueSession.of(next, after: first)
        #expect(!first.stands && other.stands && other.owner == next)
        other.end()
        #expect(QueueSession.of(next, after: other).stands, "nothing could be added after signing in again")
        #expect(!other.stands)
    }

    /* What the queue records is the picker's: under another account it is dropped, never run. */
    @Test func theFilesStayTheirPickersWhoeverIsSignedIn() {
        let session = QueueSession(owner: picker)
        #expect(TransferOwnership.of(session.owner, signedIn: next) == .drop)
        #expect(TransferOwnership.of(session.owner, signedIn: picker) == .run)
    }
}
