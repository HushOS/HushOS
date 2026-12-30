import Foundation
import Testing
@testable import HushOSKit

/* All of a file's earlier versions deleted at once: what stands at the top of its history, and one request held to that. */
@Suite struct VersionPagesTests {
    final class Server: @unchecked Sendable {
        private let lock = NSLock()
        private var requests: [(current: String, changes: Int, versions: Int?)] = []
        private var top: HistoryTop?
        let answer: @Sendable (Server) throws -> Void
        init(_ top: HistoryTop?, answer: @escaping @Sendable (Server) throws -> Void = { _ in }) { (self.top, self.answer) = (top, answer) }

        var asked: [(current: String, changes: Int, versions: Int?)] { lock.withLock { requests } }
        func set(_ top: HistoryTop?) { lock.withLock { self.top = top } }
        var history: FileHistory {
            FileHistory(now: { self.lock.withLock { self.top } }, discard: { current, changes, versions, allowed in
                guard await allowed() else { throw FamilyWriteError.notOpen }
                self.lock.withLock { self.requests.append((current, changes, versions)) }
                try self.answer(self)
            })
        }
    }

    static let asked = HistoryTop(currentVersionId: "v3", versionChanges: 7, alone: false, earlier: 2)

    /* Fails if the request names what the file has by now in the place of what the question was asked about. */
    @Test func itIsHeldToWhatTheQuestionWasAskedAbout() async {
        let server = Server(HistoryTop(currentVersionId: "v4", versionChanges: 8, alone: false, earlier: 3), answer: { _ in throw DriveAPIError.stale("") })
        #expect(await server.history.purge(beneath: "v3", versionChanges: 7, versions: 2, allowed: { true }) == .changed)
        #expect(server.asked.map(\.current) == ["v3"] && server.asked.map(\.changes) == [7] && server.asked.map(\.versions) == [2])
    }

    /* No answer: the history says whether it landed. Fails if it is asked for a second time, or taken for done while some are there. */
    @Test(arguments: [true, false]) func withoutAnAnswerTheHistoryIsReadAndNothingSentAgain(_ landed: Bool) async {
        let server = Server(Self.asked) { server in
            if landed { server.set(HistoryTop(currentVersionId: "v3", versionChanges: 9, alone: true, earlier: 0)) }
            throw DriveAPIError.transport("offline")
        }
        #expect(await server.history.purge(beneath: "v3", versionChanges: 7, versions: 2, allowed: { true }) == (landed ? .deleted : .left))
        #expect(server.asked.count == 1)
    }

    /* The save's own: nothing is sent where another version is current, where it is the only one, or where not every version is told of. */
    @Test func nothingIsSentUnlessTheSaveIsCurrentOverOthers() async {
        for (top, says) in [(Self.asked, HistoryPurge.changed), (HistoryTop(currentVersionId: "mine", versionChanges: 7, alone: true), .deleted), (nil, .notYours)] {
            let server = Server(top)
            #expect(await server.history.purge(keeping: "mine", allowed: { true }) == says)
            #expect(server.asked.isEmpty)
        }
    }

    /* The first page alone: a second one, or somebody who isn't told of all. Fails if a file with another page counts as alone, or what isn't told as nothing. */
    @Test func theFirstPageSaysWhatStandsAtTheTop() throws {
        func page(_ more: String) throws -> HistoryTop? {
            let version = #"{"id":"v3","objectId":"o","contentKeyEnvelope":"","status":"ready","contentSuite":3,"contentNonce":"","current":true,"createdAt":""}"#
            return try JSONDecoder().decode(HistoryPage.self, from: Data(#"{"versions":[\#(version)],"pastKeys":[],\#(more)}"#.utf8)).top
        }
        #expect(try page(#""nextCursor":null,"whole":true,"versionChanges":7"#) == HistoryTop(currentVersionId: "v3", versionChanges: 7, alone: true))
        #expect(try page(#""nextCursor":"n","whole":true,"versionChanges":7,"earlier":{"versions":60,"mayDelete":true,"currentVersionId":"v3"}"#)
            == HistoryTop(currentVersionId: "v3", versionChanges: 7, alone: false, earlier: 60))
        #expect(try page(#""nextCursor":null,"whole":false,"versionChanges":7"#) == nil)
        #expect(try page(#""nextCursor":null,"whole":true,"versionChanges":null"#) == nil)
        #expect(try page(#""nextCursor":null,"whole":true"#) == nil)
    }
}
