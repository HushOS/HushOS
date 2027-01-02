import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * A kept Replace keys whose folder moved before it landed (Android's FamilyRemovalTest): built again under the same keys,
 * member list and outbox id, never signed again beside it; and a folder's tags that don't open, read once more before the
 * call goes and said when they started again empty. Against the stub server with real member lists and the core's ledger.
 */
extension OnFakeDrive {
    @Suite struct FamilyRebuildTests {
        typealias Managed = FamilyManageTests.Managed
        private static let tagsCleared = "A family folder’s tags couldn’t be opened during a key change, and are now empty."
        /* Longer than the 1 KiB an empty list is padded to, so a call that carries it can be told from one that carries none. */
        private static let list = #"{"version":2,"tags":[{"id":"t1","name":"\#(String(repeating: "Recipes ", count: 200))"}],"items":{}}"#

        private static func replace(_ m: Managed) async throws -> RoleEnd {
            try await FamilyManageTests.quickly { try await m.phone.sync.replaceKeys(m.summary, workspaceId: m.family.workspaceId) }
        }

        /* The next process on the same phone: the family checked, then every kept call sent. */
        private static func relaunched(_ m: Managed) async throws -> (phone: FamilyFixture.Phone, ends: [CallEnd]) {
            let next = try await m.family.phone(m.server, records: m.phone.records, guards: m.phone.guards)
            guard case .accepted = await next.sync.sync(m.summary) else { throw FamilyFailure(message: "not accepted after the relaunch") }
            let ends = try await FamilyManageTests.quickly { try await next.sync.resumeOutbox(m.family.groupId) }
            return (next, Array(ends.values))
        }

        private static func refuse(_ code: String, _ data: [String: Any] = [:]) -> @Sendable () -> (Int, Any)? {
            nonisolated(unsafe) let body: [String: Any] = ["code": code, "message": "The folder moved.", "data": data]
            return { (409, body) }
        }

        private static let noAnswer: @Sendable () -> (Int, Any)? = { (503, ["message": "HushOS is temporarily unavailable."]) }

        private static func script(_ m: Managed, _ answers: [@Sendable () -> (Int, Any)?]) {
            m.server.lock.withLock { m.server.manage.areaRotationAnswers = answers }
        }

        /* `body` once, at the first read of the tags after the call was kept: staging reads them before, more than once. */
        private static func atTheSecondLook(_ m: Managed, _ body: @escaping @Sendable () -> Void) {
            let (server, records, me, groupId) = (m.server, m.phone.records, m.me, m.family.groupId)
            server.lock.withLock {
                server.manage.beforeDocumentGet = { kind, _ in
                    guard kind == "tags", (try? records.outboxList(userId: me, groupId: groupId))?.isEmpty == false else { return }
                    server.lock.withLock { server.manage.beforeDocumentGet = nil }
                    body()
                }
            }
        }

        private static func calls(_ m: Managed) throws -> [NSDictionary] {
            try m.server.lock.withLock { m.server.manage.areaRotationCalls }.map { try #require(try JSONSerialization.jsonObject(with: $0) as? NSDictionary) }
        }

        private static func rotation(_ call: NSDictionary) throws -> NSDictionary { try #require(call["rotation"] as? NSDictionary) }

        /* The tags a call carries: the version it re-seals, and whether it is the list these tests store. */
        private static func tags(_ call: NSDictionary) throws -> (version: Int, whole: Bool) { try carried("tags", call) }
        private static func carried(_ kind: String, _ call: NSDictionary) throws -> (version: Int, whole: Bool) {
            let documents = try #require(try rotation(call)["documents"] as? [[String: Any]])
            let tags = try #require(documents.first { $0["kind"] as? String == kind })
            let envelope = try base64urlDecode(value: try #require(tags["envelope"] as? String))
            return (try #require(tags["version"] as? Int), envelope.count > list.utf8.count)
        }

        private static func store(_ m: Managed, _ kind: String = "tags", version: Int, junk: Bool = false) throws {
            let sealed = try documentSeal(ctx: DocumentContext(workspaceId: m.family.workspaceId, kind: kind, version: UInt64(version)),
                                          workspaceKey: m.family.areaKey, json: list)
            m.server.storeDocument(m.family.workspaceId, kind, version: version, envelope: junk ? Data(repeating: 7, count: 80) : sealed)
        }

        private static func staleTags(_ m: Managed) -> [String: Any] {
            let named = ["workspaceId": m.family.workspaceId, "kind": "tags"]
            return ["workspaceId": m.family.workspaceId, "kind": "tags", "stale": [named]]
        }

        /*
         * The folder moved: gathered again, the rotation made again to a new epoch under the very same member list, grants and
         * keys, and it lands. Fails if the same bytes are only sent again (refused for ever), or the change is signed anew.
         */
        @Test(arguments: ["epoch-stale", "root-moved"])
        func aFolderThatMovedIsBuiltAgainUnderTheSameKeys(code: String) async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            Self.script(m, [Self.refuse(code)])
            #expect(try await Self.replace(m) == .landed)
            let calls = try Self.calls(m)
            try #require(calls.count == 2)
            #expect(calls[0]["roster"] as? NSDictionary == calls[1]["roster"] as? NSDictionary, "signed again")
            #expect(calls[0]["grants"] as? NSArray == calls[1]["grants"] as? NSArray)
            let (first, second) = (try Self.rotation(calls[0]), try Self.rotation(calls[1]))
            #expect(first["selfGrant"] as? NSDictionary == second["selfGrant"] as? NSDictionary)
            #expect(first["targetEpoch"] as? Int != second["targetEpoch"] as? Int, "the same epoch was sent again")
            #expect(try m.kept.isEmpty)
        }

        /*
         * Built again, then no answer: one call is kept, under the id it was first kept by, and the next process sends the build
         * made last. Fails if a second signed call is kept beside the first, or the relaunch sends the build that was refused.
         */
        @Test func aBuildMadeAgainReplacesItsOwnEntry() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let ids = Kept()
            let (records, me, groupId) = (m.phone.records, m.me, m.family.groupId)
            let look: @Sendable () -> (Int, Any)? = {
                ids.add((try? records.outboxList(userId: me, groupId: groupId).map(\.outboxId)) ?? [])
                return Self.refuse("epoch-stale")()
            }
            Self.script(m, [look, Self.noAnswer, Self.noAnswer, Self.noAnswer])
            guard case .pending = try await Self.replace(m) else { Issue.record("no answer wasn't pending"); return }
            #expect(ids.all == [try m.kept.map(\.outboxId)] && ids.all.first?.count == 1)
            let (next, ends) = try await Self.relaunched(m)
            defer { next.done() }
            #expect(ends == [.landed])
            let calls = try Self.calls(m)
            try #require(calls.count == 5)
            #expect(calls[4] == calls[1] && calls[4] != calls[0], "the relaunch sent another build than the kept one")
        }

        /*
         * `rotating`: a file's key change runs in the folder. It is walked to its end first, then the call is built again and
         * lands. Fails if the call is sent again while the run it was refused for still runs.
         */
        @Test func aKeyChangeRunningInTheFolderIsFinishedFirst() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let file = m.family.fileId
            let run = RotationStub.Run(id: UUID().uuidString.lowercased(), workspaceId: m.family.workspaceId, target: try #require(m.server.node(file)).keyEpoch + 1, applied: [])
            let server = m.server
            let running = Kept()
            let refused = Self.refuse("rotating", ["workspaceId": m.family.workspaceId, "rotationId": run.id, "nodeId": file, "targetEpoch": run.target])
            Self.script(m, [
                { server.lock.withLock { server.rotations.runs[file] = run }; return refused() },
                { running.add([server.running(file) ? "running" : "finished"]); return nil },
            ])
            #expect(try await Self.replace(m) == .landed)
            #expect(running.all == [["finished"]])
            #expect(try #require(m.server.node(file)).keyEpoch == run.target)
        }

        /*
         * A refusal naming a folder the call doesn't rotate: nothing is walked or built, and the call stays kept with the reason.
         * Fails if the server can have this phone re-key records in a folder nobody asked about.
         */
        @Test(arguments: ["rotating", "document-stale"])
        func aFolderTheCallDoesNotRotateIsLeftAlone(code: String) async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            Self.script(m, [Self.refuse(code, ["workspaceId": UUID().uuidString.lowercased(), "nodeId": m.family.fileId, "targetEpoch": 9, "kind": "tags"])])
            #expect(try await Self.replace(m) == .pending(FamilySync.notThisCalls))
            #expect(try Self.calls(m).count == 1 && m.server.rotationBatches.isEmpty)
            #expect(try m.kept.count == 1)
        }

        /*
         * Someone tagged a file after the tags were read (`document-stale`): the call carries the list as it is now, and nothing
         * is said. Fails if the older list is sent again (refused for ever) or the newer one is lost.
         */
        @Test func aNewerTagListIsCarried() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            try Self.store(m, version: 1)
            let stale = Self.refuse("document-stale", Self.staleTags(m))
            Self.script(m, [{ try? Self.store(m, version: 2); return stale() }])
            #expect(try await Self.replace(m) == .landed)
            let carried = try Self.calls(m).map(Self.tags)
            #expect(carried.map(\.whole) == [true, true])
            #expect(carried.count == 2 && carried[1].version == carried[0].version + 1)
            #expect(try await m.phone.sync.keptEnds().isEmpty)
        }

        /*
         * The server names a kind of document this app doesn't know: every build from then on carries it. Fails if it is left
         * out, then or by a later rebuild (refused `document-stale` for ever).
         */
        @Test func aKindTheServerNamedIsCarriedFromThenOn() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let envelope = try documentSeal(ctx: DocumentContext(workspaceId: m.family.workspaceId, kind: "notes", version: 1), workspaceKey: m.family.areaKey, json: Self.list)
            m.server.storeDocument(m.family.workspaceId, "notes", version: 1, envelope: envelope)
            Self.script(m, [Self.refuse("document-stale", ["workspaceId": m.family.workspaceId, "kind": "notes"]), Self.refuse("epoch-stale")])
            #expect(try await Self.replace(m) == .landed)
            let kinds = try Self.calls(m).map { try (Self.rotation($0)["documents"] as? [[String: Any]] ?? []).compactMap { $0["kind"] as? String } }
            #expect(kinds == [[], ["notes"], ["notes"]])
        }

        /* The folder's list of its links for adding files goes with its new keys, also in a call built again. */
        @Test func theFoldersLinksGoWithItsNewKeys() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            try Self.store(m, LinksSeen.documentKind, version: 3)
            Self.script(m, [Self.refuse("epoch-stale")])
            #expect(try await Self.replace(m) == .landed)
            let carried = try Self.calls(m).map { try Self.carried(LinksSeen.documentKind, $0) }
            #expect(carried.map(\.version) == [3, 3] && carried.map(\.whole) == [true, true])
        }

        /*
         * A list of links read for a key change counts as read, though the change didn't land and the app was closed since: only
         * that one or a newer one is carried on. Nobody is told of the other, as the links come back by themselves.
         */
        @Test func anOlderListOfLinksIsNotCarriedOnAfterARelaunch() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            try Self.store(m, LinksSeen.documentKind, version: 3)
            Self.script(m, [Self.noAnswer, Self.noAnswer, Self.noAnswer, Self.refuse("epoch-stale")])
            guard case .pending = try await Self.replace(m) else { Issue.record("no answer wasn't pending"); return }
            try Self.store(m, LinksSeen.documentKind, version: 2)
            let (next, ends) = try await Self.relaunched(m)
            defer { next.done() }
            #expect(ends == [.landed])
            let last = try #require(try Self.calls(m).last)
            #expect(try !Self.carried(LinksSeen.documentKind, last).whole, "an older list was carried on")
            #expect(next.vault.linksSeen.read(m.family.workspaceId) == 3)
            #expect(try await next.sync.keptEnds().isEmpty)
        }

        /*
         * The tags don't open once (junk served to this phone alone) and do when read again: only the call that carries them is
         * sent, and nothing is said. Fails if one bad read empties the family's tags.
         */
        @Test func tagsThatOpenWhenReadAgainAreKept() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            try Self.store(m, version: 1, junk: true)
            Self.atTheSecondLook(m) { try? Self.store(m, version: 1) }
            #expect(try await Self.replace(m) == .landed)
            #expect(try Self.calls(m).map(Self.tags).map(\.whole) == [true], "the tags went on empty")
            #expect(try await m.phone.sync.keptEnds().isEmpty)
        }

        /*
         * The tags open neither time: the folder gets its keys, and that its tags started again empty is still there to say in the
         * next process, until a screen said it. Fails if they are emptied without a word, or the word dies with the app.
         */
        @Test func tagsEmptiedAreSaidUntilRead() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            try Self.store(m, version: 1, junk: true)
            #expect(try await Self.replace(m) == .landed)
            #expect(try Self.calls(m).map(Self.tags).map(\.whole) == [false])
            let next = try await m.family.phone(m.server, records: m.phone.records, guards: m.phone.guards)
            defer { next.done() }
            let ends = try await next.sync.keptEnds()
            #expect(ends.map(\.cleared) == [Self.tagsCleared])
            try await next.sync.dropKeptEnds(ends)
            #expect(try await next.sync.keptEnds().isEmpty)
        }

        /*
         * The app stops between keeping a call that empties the tags and reading them again: nothing was sent, and the next
         * process reads them first. They open by then, so they are carried. Fails if a call that empties tags read only once is
         * ever sent.
         */
        @Test func aKeptCallReadsTheTagsAgainBeforeItGoes() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            try Self.store(m, version: 1, junk: true)
            let server = m.server
            Self.atTheSecondLook(m) { server.lock.withLock { server.manage.failDocumentGets = 1 } }
            #expect(try await Self.replace(m) == .pending(FamilyWords.noAnswer))
            #expect(try Self.calls(m).isEmpty && m.kept.count == 1)
            try Self.store(m, version: 1)
            let (next, ends) = try await Self.relaunched(m)
            defer { next.done() }
            #expect(ends == [.landed])
            #expect(try Self.calls(m).map(Self.tags).map(\.whole) == [true])
            #expect(try await next.sync.keptEnds().isEmpty)
        }

        /*
         * The tags stop opening while the call waits (`document-stale` for junk): read again in the rebuild and once more, then
         * emptied, and said when the call lands in the next process, not before. Fails if a rebuild empties them after one read
         * or silently.
         */
        @Test func tagsEmptiedByARebuildAreSaidWhenItLands() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            try Self.store(m, version: 1)
            let stale = Self.refuse("document-stale", Self.staleTags(m))
            let server = m.server
            Self.script(m, [{
                try? Self.store(m, version: 2, junk: true)
                server.lock.withLock { server.manage.documentGets = [:] }
                return stale()
            }, Self.noAnswer, Self.noAnswer, Self.noAnswer])
            guard case .pending = try await Self.replace(m) else { Issue.record("no answer wasn't pending"); return }
            #expect(server.lock.withLock { server.manage.documentGets["tags"] } == 2, "not read in the rebuild and once more")
            #expect(try await m.phone.sync.keptEnds().isEmpty, "said before it landed")
            let (next, ends) = try await Self.relaunched(m)
            defer { next.done() }
            #expect(ends == [.landed])
            #expect(try await next.sync.keptEnds().map(\.cleared) == [Self.tagsCleared])
        }

        /*
         * Emptied in the first build, whole again by the time the server asks for a rebuild: the tags are carried and nothing is
         * said. Fails if the note of an earlier build outlives one that read the list.
         */
        @Test func aNoteGoesWithTheBuildItWasAbout() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            try Self.store(m, version: 1, junk: true)
            let stale = Self.refuse("document-stale", Self.staleTags(m))
            Self.script(m, [{ try? Self.store(m, version: 2); return stale() }])
            #expect(try await Self.replace(m) == .landed)
            #expect(try Self.calls(m).map(Self.tags).map(\.whole) == [false, true])
            #expect(try await m.phone.sync.keptEnds().isEmpty)
        }

        /*
         * A Replace keys kept with no answer, asked for again at the next check: the kept one lands and is the change made.
         * Fails if the folder is given new keys a second time.
         */
        @Test func aKeptReplacementIsNotMadeTwice() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let chain = m.server.lock.withLock { m.server.chain.count }
            Self.script(m, [Self.noAnswer, Self.noAnswer, Self.noAnswer])
            guard case .pending = try await Self.replace(m) else { Issue.record("no answer wasn't pending"); return }
            #expect(try await Self.replace(m) == .landed)
            #expect(m.server.lock.withLock { m.server.chain.count } == chain + 1)
        }

        /*
         * A call kept with no answer that lands in the next process moves this phone's mark of the folder's list of shares to the
         * list it wrote. Fails if the mark is lost with the process: the list it wrote is then one this phone never saw.
         */
        @Test func theListsMarkOutlivesTheProcess() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            _ = try await FamilySharingTests.sharedFile(m)
            let root = try #require(await m.phone.vault.familyFolder(m.family.rootId, in: m.family.workspaceId))
            let link = try FamilySharingTests.workLink(m, try await m.phone.vault.createLink(for: root, password: nil, expiresAt: nil).link)
            m.server.lock.withLock { m.server.manage.rootLinks = [link] }
            FamilySharingTests.serveLive(m)
            Self.script(m, [Self.noAnswer, Self.noAnswer, Self.noAnswer])
            guard case .pending = try await Self.replace(m) else { Issue.record("no answer wasn't pending"); return }
            let before = try #require(try m.phone.vault.sharesMarks.read(m.family.workspaceId))
            let (next, ends) = try await Self.relaunched(m)
            defer { next.done() }
            #expect(ends == [.landed])
            let after = try #require(try next.vault.sharesMarks.read(m.family.workspaceId))
            #expect(after != before, "the mark stayed at the list before the key change")
        }
    }
}

/* What a scripted answer saw, in order. */
private final class Kept: @unchecked Sendable {
    private let lock = NSLock()
    private var seen: [[String]] = []
    func add(_ ids: [String]) { lock.withLock { seen.append(ids) } }
    var all: [[String]] { lock.withLock { seen } }
}
