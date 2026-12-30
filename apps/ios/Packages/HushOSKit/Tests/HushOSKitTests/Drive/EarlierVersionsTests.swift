import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/* Remove earlier versions: which go, held to the figures the question was asked with, and what is said of what stays. */
@MainActor @Suite struct EarlierVersionsTests {

    nonisolated static func figures(_ more: String = "") throws -> StorageBreakdown {
        try JSONDecoder().decode(StorageBreakdown.self, from: Data(#"{"trashBytes":"9","trashItems":1,"supersededBytes":"5","supersededVersions":1\#(more)}"#.utf8))
    }

    /* A drive's earlier versions by when each was replaced, taken two at a time. */
    @MainActor final class Shelf {
        var replaced: [Int]
        var asked: [String?] = []
        var signedIn = true
        /* What happens as a batch has gone, by its number. */
        var after: @MainActor (Shelf, Int) throws -> Void = { _, _ in }
        init(_ replaced: [Int]) { self.replaced = replaced }

        func batch(_ upTo: String?) throws -> EmptyTrashResult? {
            asked.append(upTo)
            let may = replaced.filter { $0 <= upTo.flatMap(Int.init) ?? .max }
            let going = may.prefix(2)
            replaced.removeAll { going.contains($0) }
            try after(self, asked.count)
            return EmptyTrashResult(purged: going.count, remaining: 0, removable: may.count - going.count)
        }
        func now() throws -> StorageBreakdown {
            try EarlierVersionsTests.figures(#","removableBytes":"\#(replaced.count * 1000)","removableUpTo":\#(replaced.max().map { "\"\($0)\"" } ?? "null")"#)
        }
        func remove(_ shown: StorageBreakdown? = nil) async throws -> EarlierVersions.Removed {
            await EarlierVersions.remove(try #require((try shown ?? now()).asked(shown: 0)), stands: { signedIn }, batch: batch, figures: now)
        }
    }

    /* Another device saves over a file while the batches go. Fails if a batch goes without the time the question was asked with, or with a later one. */
    @Test func whatIsReplacedAfterTheQuestionStays() async throws {
        let shelf = Shelf([1, 2, 3, 4, 5])
        shelf.after = { shelf, _ in shelf.replaced.append(9) }
        guard case .all(count: 5) = try await shelf.remove() else { Issue.record("not all"); return }
        #expect(shelf.asked == ["5", "5", "5"])
        #expect(shelf.replaced == [9, 9, 9])
    }

    /* The figures are read again while the question is up. Fails if what was pressed takes on the later ones. */
    @Test func whatWasPressedIsWhatIsAskedFor() async throws {
        let shelf = Shelf([1, 2])
        let asked = try #require(try shelf.now().asked(shown: 2000))
        shelf.replaced += [3]
        #expect(try shelf.now().asked(shown: 3000) != asked)
        _ = await EarlierVersions.remove(asked, stands: { true }, batch: shelf.batch, figures: shelf.now)
        #expect(shelf.asked == ["2"] && shelf.replaced == [3])
    }

    /* Only files in the Trash have any. Fails if there is nothing to press then, or the question leaves out where they are. */
    @Test func thoseOfFilesInTheTrashAloneCanGo() throws {
        let only = try JSONDecoder().decode(StorageBreakdown.self, from: Data(#"""
        {"trashBytes":"900","trashItems":1,"supersededBytes":"0","supersededVersions":0,"removableBytes":"600","removableUpTo":"2026-12-30T20:00:00.000Z"}
        """#.utf8))
        let shown = only.parts(of: 5000, makeRoom: false).versions
        #expect(shown == 0)
        #expect(only.asked(shown: shown)?.words == "This deletes \(formatSpace(600)), including from files in the Trash, and can’t be undone.")
    }

    /* Signed out after the first batch. Fails if another is sent, or anything is said. */
    @Test func aSignOutPartWaySendsNoOther() async throws {
        let shelf = Shelf([1, 2, 3, 4, 5])
        shelf.after = { shelf, _ in shelf.signedIn = false }
        guard case .over = try await shelf.remove() else { Issue.record("not over"); return }
        #expect(shelf.asked.count == 1 && shelf.replaced == [3, 4, 5])
    }

    /* The second batch lands and its answer is lost: what is there says how it went. Fails if it is sent again, or said to have failed with none left. */
    @Test(arguments: [[1, 2, 3], [1, 2, 3, 4, 5]]) func aLostAnswerIsReadNotSentAgain(_ there: [Int]) async throws {
        let shelf = Shelf(there)
        shelf.after = { _, batch in if batch == 2 { throw DriveAPIError.transport("lost") } }
        let removed = try await shelf.remove()
        #expect(shelf.asked.count == 2)
        switch removed {
        case .all: #expect(there.count == 3)
        case .left(let bytes, let why):
            let why = try #require(why)
            #expect(there.count == 5 && bytes == 1000 && EarlierVersions.mayHaveLanded(why))
        case .over, .unknown: Issue.record("\(removed)")
        }
    }

    /*
     * The last answer is lost, and another device saved over a file meanwhile. Fails if that one, which wasn't asked about, reads as
     * one that couldn't be removed, if a batch the server refused is said to be unknown, or if its size counts with what is left.
     */
    @Test func whatCameSinceIsNotWhatCouldNotBeRemoved() async throws {
        let lost = Shelf([1, 2])
        lost.after = { shelf, _ in shelf.replaced.append(9); throw DriveAPIError.transport("lost") }
        guard case .unknown = try await lost.remove() else { Issue.record("not unknown"); return }
        #expect(lost.asked.count == 1)
        let refused = Shelf([1, 2, 3])
        refused.after = { shelf, batch in if batch == 2 { shelf.replaced = [3, 9]; throw DriveAPIError.forbidden("No.") } }
        guard case .left(bytes: nil, why: _?) = try await refused.remove() else { Issue.record("not left"); return }
    }

    /*
     * What the server, or something in front of it, said to a batch. Fails if a refusal is taken for a lost answer, or a page in
     * HushOS's place, a server too busy or an answer that doesn't read for a refusal.
     */
    @Test(arguments: Answers.cases.indices) func onlyARefusalSaysThatNoneWent(_ at: Int) async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [Answers.self]
        let api = DriveAPI(session: SharedKeychain.Session(origin: "https://case-\(at).test", token: "t", userId: "u"), configuration: configuration)
        do {
            _ = try await api.discardSuperseded(workspaceId: "w", upTo: nil)
            Issue.record("taken for an answer")
        } catch {
            #expect(EarlierVersions.mayHaveLanded(error) == Answers.cases[at].lost, "\(error)")
        }
    }

    /* Answers with the case its host names. */
    final class Answers: URLProtocol {
        static let cases: [(status: Int, body: String, lost: Bool)] = [
            (403, #"{"code":"forbidden","message":"No."}"#, false), (404, #"{"code":"not-found","message":"No."}"#, false),
            (501, #"{"code":"unsupported","message":"No."}"#, false), (409, #"{"code":"stale","message":"No."}"#, false),
            (403, "<html>Sign in</html>", true), (404, "<html>Gone</html>", true), (200, "<html>Sign in</html>", true), (200, "{}", true),
            (408, "", true), (429, #"{"code":"rate-limited","message":"Wait."}"#, true), (502, "", true),
        ]
        override class func canInit(with request: URLRequest) -> Bool { true }
        override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
        override func startLoading() {
            let said = Self.cases[Int(request.url!.host!.filter(\.isNumber))!]
            client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: said.status, httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data(said.body.utf8))
            client?.urlProtocolDidFinishLoading(self)
        }
        override func stopLoading() {}
    }

    /* Nothing answers any more after the batch. Fails if they are said to be still there. */
    @Test func noFiguresAfterALostAnswerSayNothing() async throws {
        let asked = try #require(try Shelf([1]).now().asked(shown: 0))
        let removed = await EarlierVersions.remove(asked, stands: { true }, batch: { _ in throw DriveAPIError.transport("lost") }, figures: { throw DriveAPIError.transport("lost") })
        guard case .unknown = removed else { Issue.record("\(removed)"); return }
    }

    /*
     * A server that doesn't say `removable` takes 200 at a time, and leaves the one of a file in the Trash out of what remains. Fails
     * if that one stays and is said to be gone.
     */
    @Test func anOlderServersLastOneInTheTrashGoesToo() async throws {
        var there = 201
        let removed = await EarlierVersions.remove(try #require(try Self.figures().asked(shown: 0)), stands: { true }, batch: { _ in
            let going = min(there, 200)
            there -= going
            return EmptyTrashResult(purged: going, remaining: 0)
        }, figures: { nil })
        guard case .all(count: 201) = removed else { Issue.record("\(removed)"); return }
        #expect(there == 0)
    }

    /* Where room is short. Fails if they are offered though they give none back, or not though they may. */
    @Test func whereRoomIsShortOnlyWhatGivesSomeBackIsOffered() throws {
        func account(_ makeRoom: Bool) throws -> StorageAllowance {
            try JSONDecoder().decode(StorageAllowance.self, from: Data(#"{"workspaceId":"w","quotaBytes":"9000","usedBytes":"9000","reservedBytes":"0","availableBytes":"0","versionsMakeRoom":\#(makeRoom)}"#.utf8))
        }
        let time = #""removableUpTo":"2026-12-30T20:00:00.000Z""#
        let some = try Self.figures(#","removableBytes":"600",\#(time)"#), none = try Self.figures(#","removableBytes":"0",\#(time)"#)
        #expect(some.asked(toFreeRoomOf: try account(false))?.words.contains(formatSpace(600)) == true)
        #expect(some.asked(toFreeRoomOf: try account(true)) == nil)
        #expect(none.asked(toFreeRoomOf: try account(false)) == nil && none.asked(shown: 0) != nil)
        let older = try JSONDecoder().decode(StorageBreakdown.self, from: Data(#"{"trashBytes":"9","trashItems":1,"supersededBytes":"0","supersededVersions":0}"#.utf8))
        #expect(older.asked(toFreeRoomOf: try account(false)) != nil)
    }

    /* What a waiting file needs, against what its upload asks the server for. Fails if it is the plain file's length, or less than is asked for. */
    @Test func aWaitingFileNeedsItsSealedSize() throws {
        for size in [0, 1000, 8_388_609, 3_000_000_000] as [UInt64] {
            let text = Thumbnails.room(for: Int64(size), name: "a.txt", mime: nil), photo = Thumbnails.room(for: Int64(size), name: "a.jpg", mime: nil)
            #expect(text == Int64(try contentLayout(suite: HushOSCore.contentSuite(), plaintextSize: size, thumbnailBytes: 0).ciphertextSize))
            #expect(photo >= Int64(try contentLayout(suite: HushOSCore.contentSuite(), plaintextSize: size, thumbnailBytes: UInt32(Thumbnails.maxBytes)).ciphertextSize))
        }
    }

    /* The server took none though it has some. Fails if they are said to be removed. */
    @Test func noneTakenIsNotAllRemoved() async throws {
        let shelf = Shelf([1])
        let shown = try shelf.now()
        let removed = await EarlierVersions.remove(try #require(shown.asked(shown: 0)), stands: { true }, batch: { _ in EmptyTrashResult(purged: 0, remaining: 1) }, figures: shelf.now)
        guard case .left(nil, nil) = removed else { Issue.record("\(removed)"); return }
    }

    /*
     * A server from before it said how much may go counts in the old fields, so at 0 there may still be some, and has no time to be held
     * to. Fails if its silence is read as "none", which a newer server says with null.
     */
    @Test func anOlderServersFiguresAreReadAsWhatTheyAre() throws {
        #expect(try Self.figures().removable == .init(bytes: 5, all: false, any: true))
        #expect(try Self.figures().removableUpTo == .unsaid)
        #expect(try Self.figures(#","removableBytes":"0""#).removable == .init(bytes: 0, all: true, any: false))
        #expect(try Self.figures(#","removableBytes":"0","removableUpTo":null"#).removable == .init(bytes: 0, all: true, any: false))
        // One restored has the bytes of the file itself: no bytes come back, and it is there all the same.
        #expect(try Self.figures(#","removableBytes":"0","removableUpTo":"2026-12-30T20:00:00.000Z""#).removable == .init(bytes: 0, all: true, any: true))
    }
}
