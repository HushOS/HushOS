import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * Remove from family on this phone (Android's FamilyRemovalTest, the web's removal.ts), against the stub server with real
 * member lists and the core's ledger. Maya's phone manages the family and let Grace in: she is removed with new keys for every
 * folder in one call, only as the membership that was confirmed, and what stops part way goes on at the next open.
 */
extension OnFakeDrive {
    @Suite struct FamilyRemovalTests {
        typealias Managed = FamilyManageTests.Managed
        private static let later = "This isn’t finished. HushOS carries on the next time you open Lindqvist family."
        private static let stale: @Sendable (FamilyServer) -> @Sendable ([String: Any]) -> (Int, Any)? = { server in
            { _ in
                try? server.creatorChangesTheList()
                return (409, ["code": "stale", "message": "Another change to the family landed first."])
            }
        }
        /*
         * A share listed elsewhere since this phone last saw the folder's list whole: its digest. A mark only moved past the list
         * (as the call's own reading does) leaves it out; one that counts the list as seen has it.
         */
        private static func listedSince(_ m: Managed) async throws -> String {
            _ = try await FamilySharingTests.sharedFile(m)
            _ = try await m.phone.sync.rekeyDueItems(try await view(m))
            let read = try await m.phone.vault.readList(m.family.workspaceId)
            let new = try FamilySharingTests.phantom(m)
            let next = try await FamilySharingTests.elsewhere(m, after: read.json, try await m.phone.vault.checkList(m.family.workspaceId, read: read) + [new],
                                                              version: read.version + 1)
            m.server.storeDocument(m.family.workspaceId, "family-shares", version: read.version + 1, envelope: next.envelope)
            #expect(!countsAsSeen(new.digest, by: m.me, in: m.family.workspaceId))
            return new.digest
        }
        private static func countsAsSeen(_ digest: String, by me: String, in workspace: String) -> Bool {
            ((try? FamilySharesMarks.shared(for: me).read(workspace)) ?? nil)?.seen.contains { $0.records?.contains(digest) == true } == true
        }
        private static let noAnswer = answering(503, ["message": "HushOS is temporarily unavailable."])

        /* Grace let in, and the server landing new keys with a member list. */
        private static func family(managing: Bool = false) async throws -> Managed {
            let m = try await FamilyManageTests.managed()
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.letIn(m.summary, try await m.waitingGrace()) } == .landed)
            if managing {
                #expect(try await FamilyManageTests.quickly { try await m.phone.sync.changeRole(m.summary, userId: Self.grace(m), first: "Grace", change: .grant) } == .landed)
            }
            m.server.lock.withLock {
                m.server.manage.landsKeys = true
                m.server.manage.callBodies = []
            }
            return m
        }

        private static func grace(_ m: Managed) -> String { m.grace.userId.lowercased() }

        private static func view(_ m: Managed, on phone: FamilyFixture.Phone? = nil) async throws -> FamilyView {
            guard case .accepted(let view) = await (phone ?? m.phone).sync.sync(m.summary) else { throw FamilyFailure(message: "not accepted") }
            return view
        }

        /* Grace's entry as the page shows it: the membership a removal is confirmed against. */
        private static func entry(_ m: Managed, on phone: FamilyFixture.Phone? = nil) async throws -> FamilyMember {
            try #require(try await view(m, on: phone).members.first { $0.userId.lowercased() == grace(m) })
        }

        private static func isIn(_ m: Managed, on phone: FamilyFixture.Phone? = nil) async throws -> Bool { try await !stillIn(m, [grace(m)], on: phone).isEmpty }
        private static func stillIn(_ m: Managed, _ people: [String], on phone: FamilyFixture.Phone? = nil) async throws -> [String] {
            try await view(m, on: phone).members.map { $0.userId.lowercased() }.filter(people.contains)
        }

        private final class Steps: @unchecked Sendable {
            private let lock = NSLock()
            private var steps: [RemovalStep] = []
            func add(_ step: RemovalStep) { lock.withLock { steps.append(step) } }
            var all: [RemovalStep] { lock.withLock { steps } }
        }

        private static func remove(_ m: Managed, as confirmed: FamilyMember? = nil, demote: Bool = false, plans: [String] = [], carried: KeptRemoval? = nil,
                                   steps: Steps? = nil) async throws -> RemovalEnd {
            let entry = if let confirmed { confirmed } else { try await entry(m) }
            return try await FamilyManageTests.quickly {
                try await m.phone.sync.removeMember(m.summary, entry, first: "Grace", demoteFirst: demote, endsLapsed: plans, carried: carried) { steps?.add($0) }
            }
        }

        private final class Late: @unchecked Sendable {
            private let lock = NSLock()
            private var by: TimeInterval = 0
            func pass(_ seconds: TimeInterval) { lock.withLock { by += seconds } }
            var now: Date { lock.withLock { Date().addingTimeInterval(by) } }
        }

        private final class Kept: @unchecked Sendable {
            private let lock = NSLock()
            private var held: Data?
            func take(from file: URL) { lock.withLock { held = try? Data(contentsOf: file) } }
            var data: Data? { lock.withLock { held } }
        }

        private final class Once: @unchecked Sendable {
            private let lock = NSLock()
            private var done = false
            func first() -> Bool { lock.withLock { defer { done = true }; return !done } }
        }

        private static func isPending(_ end: RemovalEnd) -> Bool { end == .pending(later) }

        private static func answers(_ m: Managed, _ answers: [@Sendable ([String: Any]) -> (Int, Any)?]) {
            m.server.lock.withLock { m.server.manage.removeAnswers = answers }
        }

        /* The removals sent, as JSON, and their bytes. */
        private static func sent(_ m: Managed) throws -> [[String: Any]] {
            try raw(m).map { try #require(try JSONSerialization.jsonObject(with: $0) as? [String: Any]) }
        }
        private static func raw(_ m: Managed) -> [Data] { m.server.lock.withLock { m.server.manage.removeCalls } }
        private static func paused(_ m: Managed) -> [String] { m.server.lock.withLock { m.server.manage.paused } }
        private static func intents(_ m: Managed) throws -> [KeptRemoval] { try m.phone.records.removals(userId: m.me, groupId: m.family.groupId) }

        /* The next process on the same phone opens the family's page: every kept call sent, then the removals gone on with; what is to be said. */
        private static func relaunched(_ m: Managed) async throws -> (phone: FamilyFixture.Phone, ends: [String: CallEnd], said: [String]) {
            let next = try await m.family.phone(m.server, records: m.phone.records, guards: m.phone.guards)
            _ = try await view(m, on: next)
            let names = [m.family.creator.userId.lowercased(): "Sam"]
            let ends = try await FamilyManageTests.quickly { try await next.sync.resumeOutbox(m.family.groupId, names: names) }
            return (next, ends, try await next.sync.keptEnds().compactMap(\.cleared))
        }

        private static func letAdaIn(_ m: Managed) async throws -> String {
            let ada = try await onLargeStack { try FamilyPerson() }
            m.server.waiting(ada, email: "ada@example.com", name: "Ada Holt")
            let waiting = try #require(try await m.phone.sync.waitingToJoin(m.family.groupId).first { $0.userId == ada.userId.lowercased() })
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.letIn(m.summary, waiting) } == .landed)
            return ada.userId.lowercased()
        }

        /*
         * One call removes her and gives the folder new keys, which go to everyone but her; the folder opens under them here,
         * and nothing is kept after. Fails if she stays, is given the new key, or the folder keeps the key she holds.
         */
        @Test func aRemovalGivesEveryFolderNewKeysSheIsNotGiven() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let steps = Steps()
            #expect(try await Self.remove(m, steps: steps) == .removed)
            #expect(steps.all == [.hold, .remove])
            let calls = try Self.sent(m)
            try #require(calls.count == 1)
            #expect((calls[0]["rotations"] as? [[String: Any]])?.map { $0["workspaceId"] as? String } == [m.family.workspaceId.lowercased()])
            let given = Set((calls[0]["grants"] as? [[String: Any]] ?? []).compactMap { ($0["granteeUserId"] as? String)?.lowercased() })
            #expect(given == [m.me.lowercased(), m.family.creator.userId.lowercased()])
            let view = try await Self.view(m)
            #expect(!view.members.contains { $0.userId.lowercased() == Self.grace(m) })
            #expect(view.areas.first?.opened == true && view.areas.first?.rootListed == true)
            #expect(try m.kept.isEmpty && Self.intents(m).isEmpty)
        }

        /*
         * Her changes are paused before anything is read of the folders, and again right before they are read. Fails if she
         * could still share, or start a key change, between the last look and the new keys.
         */
        @Test func herChangesArePausedBeforeTheFoldersAreRead() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let entry = try await Self.entry(m)
            let before = m.server.traffic.count
            #expect(try await Self.remove(m, as: entry) == .removed)
            let order = m.server.traffic.dropFirst(before).map(\.url).filter { $0.hasSuffix("/hold") || $0.hasSuffix("/root") || $0.hasSuffix("/remove") }
            let lastPause = try #require(order.lastIndex { $0.hasSuffix("/hold") })
            let read = try #require(order.firstIndex { $0.hasSuffix("/root") })
            #expect(order.first?.hasSuffix("/hold") == true && lastPause < read && order.last?.hasSuffix("/remove") == true, "\(order)")
            #expect(Self.paused(m) == [Self.grace(m), Self.grace(m)])
        }

        /*
         * What she shared until then outlives her: the folder's list is read under the pause and its mark kept before the member
         * list moves. A list served behind it afterwards is known as older. Another manager's change while it is read has it read
         * again over that one. Fails if the removal never reads the lists, or signs over a family whose lists it didn't see.
         */
        @Test(arguments: [false, true]) func theFoldersListIsSeenBeforeTheMemberListMoves(moves: Bool) async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let listed = try await Self.listedSince(m)
            let seen = Steps()
            let (me, workspace, server) = (m.me, m.family.workspaceId, m.server)
            if moves {
                server.lock.withLock {
                    server.manage.beforeDocumentGet = { kind, _ in
                        guard kind == "family-shares", server.lock.withLock({ server.manage.paused.count }) == 2 else { return }
                        server.lock.withLock { server.manage.beforeDocumentGet = nil }
                        try? server.creatorChangesTheList()
                    }
                }
            }
            Self.answers(m, [{ _ in
                if Self.countsAsSeen(listed, by: me, in: workspace) { seen.add(.remove) }
                return nil
            }])
            #expect(try await Self.remove(m) == .removed)
            #expect(seen.all == [.remove], "the list wasn't read before the removal was sent")
            #expect(Self.paused(m).count == (moves ? 3 : 2))
        }

        /*
         * Who is here isn't answered as the lists are looked at, before them or after: she is taken out all the same, as on the
         * web and Android, and the list counts for nothing. Fails if a server that won't answer that keeps her in the family,
         * or if a list nobody vouched for is taken as seen while she was in.
         */
        @Test(arguments: [1, 2]) func aLookWithoutAnAnswerDoesNotKeepHerIn(unanswered: Int) async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let (listed, entry) = (try await Self.listedSince(m), try await Self.entry(m))
            let (me, workspace, server) = (m.me, m.family.workspaceId, m.server)
            let (looks, counted) = (Steps(), Steps())
            server.lock.withLock {
                server.beforeDetail = { _ in
                    // Under the second pause, the one the lists are read under.
                    guard server.lock.withLock({ server.manage.paused.count }) == 2 else { return }
                    looks.add(.hold)
                    let fails = looks.all.count == unanswered
                    server.lock.withLock { server.detailFails = fails }
                }
            }
            Self.answers(m, [{ _ in
                if Self.countsAsSeen(listed, by: me, in: workspace) { counted.add(.remove) }
                return nil
            }])
            #expect(try await Self.remove(m, as: entry) == .removed)
            #expect(looks.all.count >= unanswered, "the look wasn't the one left unanswered")
            #expect(counted.all.isEmpty, "a list nobody vouched for counted as seen")
            #expect(Self.paused(m) == [Self.grace(m), Self.grace(m)])
            #expect(try await !Self.isIn(m))
        }

        /*
         * The lists took longer to read than a pause is counted on, or the pause's own answer took that long to get here: she is
         * paused again and they are read again. Fails if the server may have let her go on sharing before the member list moved.
         */
        @Test(arguments: ["read", "answer"]) func aSlowReadOfTheFoldersIsMadeAgainUnderANewPause(slow: String) async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            _ = try await FamilySharingTests.sharedFile(m)
            let (late, server, entry) = (Late(), m.server, try await Self.entry(m))
            server.lock.withLock {
                if slow == "read" {
                    server.manage.beforeDocumentGet = { kind, _ in
                        guard kind == "family-shares", server.lock.withLock({ server.manage.paused.count }) == 2 else { return }
                        server.lock.withLock { server.manage.beforeDocumentGet = nil }
                        late.pass(FamilySync.holdLasts + 1)
                    }
                } else {
                    // The second pause, placed on the server, answers late.
                    server.manage.beforeAnswer = { _, path in
                        guard path.hasSuffix("/hold"), server.lock.withLock({ server.manage.paused.count }) == 1 else { return }
                        late.pass(FamilySync.holdLasts + 1)
                    }
                }
            }
            #expect(try await FamilySync.$clock.withValue({ late.now }) { try await Self.remove(m, as: entry) } == .removed)
            #expect(Self.paused(m).count == 3)
        }

        /*
         * Every read of the lists outlasts its pause: she is taken out all the same, and nothing read then counts as seen while
         * she was in. Fails if a slow server keeps her in, or a list she could write again by then vouches for what is on it.
         */
        @Test func readsThatOutlastEveryPauseCountForNothing() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let listed = try await Self.listedSince(m)
            let (late, server, entry) = (Late(), m.server, try await Self.entry(m))
            let (me, workspace, counted) = (m.me, m.family.workspaceId, Steps())
            server.lock.withLock {
                server.manage.beforeDocumentGet = { kind, _ in
                    if kind == "family-shares", server.lock.withLock({ server.manage.paused.count }) >= 2 { late.pass(FamilySync.holdLasts + 1) }
                }
            }
            Self.answers(m, [{ _ in
                if Self.countsAsSeen(listed, by: me, in: workspace) { counted.add(.remove) }
                return nil
            }])
            #expect(try await FamilySync.$clock.withValue({ late.now }) { try await Self.remove(m, as: entry) } == .removed)
            #expect(Self.paused(m).count == 1 + FamilySync.removalLooks)
            #expect(counted.all.isEmpty, "a list read past the pause counted as seen")
        }

        /*
         * The folder moved before the call landed: it is built again under the same member list, and she is paused again first.
         * Fails if she can draw a key above the new one while it is made.
         */
        @Test func aRemovalBuiltAgainPausesHerFirst() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            Self.answers(m, [answering(409, ["code": "epoch-stale", "message": "The folder moved.", "data": [String: Any]()])])
            #expect(try await Self.remove(m) == .removed)
            let calls = try Self.sent(m)
            try #require(calls.count == 2)
            #expect(calls[0]["roster"] as? NSDictionary == calls[1]["roster"] as? NSDictionary, "signed again")
            #expect(Self.paused(m).count == 3)
        }

        /*
         * Someone paused Maya first (`held`): nothing is signed, and whoever did is named only as the server names them. Fails
         * if the removal goes on, or blames a guess.
         */
        @Test func aPausedManagerSendsNothingAndNamesOnlyWhomTheServerNames() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let (me, sam) = (m.me.lowercased(), m.family.creator.userId.lowercased())
            m.server.lock.withLock {
                m.server.manage.pauseAnswer = (409, ["code": "held", "message": "Your changes are paused."])
                m.server.manage.holds = [["userId": me, "heldBy": sam], ["userId": sam, "heldBy": me]]
            }
            #expect(try await Self.remove(m) == .held(by: sam, targetManages: false))
            m.server.lock.withLock { m.server.manage.holds = [["userId": me, "heldBy": NSNull()]] }
            #expect(try await Self.remove(m) == .held(by: nil, targetManages: false))
            #expect(Self.raw(m).isEmpty)
            #expect(try m.kept.isEmpty && Self.intents(m).isEmpty)
        }

        /*
         * Grace manages the family and paused Maya first. Stop managing, then remove: managing is taken from her, then she is
         * removed. Fails if the pause is said as a stranger's, or the removal is held to her entry before the first step.
         */
        @Test func someoneWhoManagesIsStoppedManagingFirst() async throws {
            let m = try await Self.family(managing: true)
            defer { m.phone.done() }
            let (me, grace) = (m.me.lowercased(), Self.grace(m))
            m.server.lock.withLock {
                m.server.manage.pauseAnswer = (409, ["code": "held", "message": "Your changes are paused."])
                m.server.manage.holds = [["userId": me, "heldBy": grace]]
            }
            #expect(try await Self.remove(m) == .held(by: grace, targetManages: true))
            m.server.lock.withLock { m.server.manage.pauseAnswer = nil; m.server.manage.holds = [] }
            let steps = Steps()
            let end = try await Self.remove(m, demote: true, steps: steps)
            #expect(end == .removed, "\(end)")
            #expect(steps.all == [.demote, .hold, .remove])
            #expect(try await !Self.isIn(m))
        }

        /*
         * Plans she pays for that give nothing end with her: asked about first, nothing paused or signed; confirmed, the removal
         * carries exactly those. Another one meanwhile is asked about too. Fails if a plan is ended unasked.
         */
        @Test func plansThatWouldEndAreAskedAboutBeforeAnythingChanges() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let first: [String: Any] = ["id": "plan-1", "name": "Family Pro (monthly)", "standing": "paused"]
            let second: [String: Any] = ["id": "plan-2", "name": "Photos (yearly)", "standing": "payment-failed"]
            func serve(_ plans: [[String: Any]]) { m.server.lock.withLock { m.server.manage.previewAnswer = (200, ["plans": plans]) } }
            serve([first])
            guard case .endsLapsed(let plans, let carried) = try await Self.remove(m) else { Issue.record("not asked"); return }
            #expect(plans == [FamilyLapsedPlan(id: "plan-1", name: "Family Pro (monthly)", paused: true)])
            #expect(Self.paused(m).isEmpty && Self.raw(m).isEmpty)
            serve([first, second])
            guard case .endsLapsed(let both, _) = try await Self.remove(m, plans: ["plan-1"], carried: carried) else { Issue.record("the second wasn't asked about"); return }
            #expect(both.map(\.id) == ["plan-1", "plan-2"] && Self.paused(m).isEmpty)
            #expect(try await Self.remove(m, plans: ["plan-1", "plan-2"], carried: carried) == .removed)
            #expect(try Self.sent(m).map { $0["endsLapsed"] as? [String] } == [["plan-1", "plan-2"]])
        }

        /* She pays for the family's own plan: the server's words, and nothing paused or signed. Fails if the removal starts all the same. */
        @Test func someoneWhoPaysForTheFamilyStaysWithTheServersWords() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let words = "They pay for the family’s plan. They need to cancel it first."
            m.server.lock.withLock { m.server.manage.previewAnswer = (409, ["code": "payer", "message": words]) }
            #expect(try await Self.remove(m) == .failed(words))
            #expect(Self.paused(m).isEmpty && Self.raw(m).isEmpty)
            #expect(try Self.intents(m).isEmpty)
        }

        /*
         * No answer three times: kept. Pressed again, or in the next process, the very same call is sent and lands. Fails if a
         * second removal, with keys of its own, is signed beside one that may still land, or the kept one is lost.
         */
        @Test(arguments: [true, false]) func aRemovalKeptUnansweredIsSentAgainAsItWas(relaunch: Bool) async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            Self.answers(m, Array(repeating: Self.noAnswer, count: 3))
            #expect(Self.isPending(try await Self.remove(m, plans: ["plan-1"])))
            #expect(try m.kept.count == 1)
            if relaunch {
                let next = try await Self.relaunched(m)
                defer { next.phone.done() }
                #expect(Array(next.ends.values) == [.landed])
                #expect(next.said == ["Grace is no longer in \(m.summary.name)."])
                #expect(try await !Self.isIn(m, on: next.phone))
            } else {
                #expect(try await Self.remove(m, plans: ["plan-1"]) == .removed)
                #expect(try await !Self.isIn(m))
                #expect(try await m.phone.sync.keptEnds().isEmpty, "said again behind the sheet that says it")
            }
            #expect(Self.raw(m).count == 4 && Set(Self.raw(m)).count == 1)
            #expect(try m.kept.isEmpty && Self.intents(m).isEmpty)
        }

        /*
         * The very first read of the family gets no answer: the removal is on disk before that read is asked, and goes on at the
         * next open. While the server stays silent there it is kept on. Fails if "keeps the change" is said with nothing kept, or
         * an app stopped on the way forgets it.
         */
        @Test func aRemovalIsKeptBeforeAnythingIsAsked() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let entry = try await Self.entry(m)
            let server = m.server
            server.lock.withLock { server.rostersFail = true }
            let (kept, records, me, groupId) = (Once(), m.phone.records, m.me, m.family.groupId)
            server.lock.withLock {
                server.manage.beforeAnswer = { _, _ in
                    if (try? records.removals(userId: me, groupId: groupId))?.isEmpty == true { _ = kept.first() }
                }
            }
            #expect(Self.isPending(try await Self.remove(m, as: entry)))
            server.lock.withLock { server.manage.beforeAnswer = nil }
            #expect(kept.first(), "asked the server before the removal was on disk")
            #expect(Self.paused(m).isEmpty)
            #expect(try Self.intents(m).map(\.userId) == [Self.grace(m)])
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.resumeOutbox(m.family.groupId) }.isEmpty)
            #expect(try Self.intents(m).count == 1)
            m.server.lock.withLock { m.server.rostersFail = false }
            let next = try await Self.relaunched(m)
            defer { next.phone.done() }
            #expect(next.ends == [Self.grace(m): .landed])
            #expect(next.said == ["Grace is no longer in Lindqvist family."])
            #expect(try await !Self.isIn(m, on: next.phone))
            #expect(try Self.intents(m).isEmpty)
        }

        /*
         * Ada left and nobody marked her left: known at the start, or found out when the server refuses the removal. She is
         * marked first, the key change that made is finished, and Grace is removed. Fails if the removal stops there, or she
         * who left is taken for the one removed.
         */
        @Test(arguments: [true, false]) func someoneElsesLeavingIsFinishedFirst(known: Bool) async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let ada = try await Self.letAdaIn(m)
            let server = m.server
            let leaves: @Sendable () -> Void = { server.lock.withLock { server.departed.insert(ada); server.dueMarkLeft = [ada] } }
            if known { leaves() } else { Self.answers(m, [{ _ in leaves(); return nil }]) }
            #expect(try await Self.remove(m) == .removed)
            #expect(Self.raw(m).count == (known ? 1 : 2))
            #expect(server.lock.withLock { server.manage.rosterCalls.count } == 1)
            #expect(try await Self.stillIn(m, [Self.grace(m), ada]).isEmpty)
            #expect(try m.kept.isEmpty && Self.intents(m).isEmpty)
        }

        /*
         * Grace started her account over, and Ada left: Grace is removed in one call, which marks Ada left too, with nobody
         * asked about Grace's new keys and no key made for them. Fails if her new keys have to be accepted to remove her.
         */
        @Test func nobodysNewKeysAreAskedAboutToRemoveThem() async throws {
            let m = try await Self.family(managing: true)
            defer { m.phone.done() }
            let ada = try await Self.letAdaIn(m)
            _ = try m.server.replaceKeys(of: FamilyManageTests.graceEmail)
            m.server.lock.withLock {
                m.server.manage.links = [:]
                m.server.manage.rosterCalls = []
                m.server.departed = [ada]
                m.server.dueMarkLeft = [ada]
            }
            let steps = Steps()
            let end = try await Self.remove(m, demote: true, steps: steps)
            #expect(end == .removed, "\(end)")
            #expect(steps.all == [.hold, .remove])
            #expect(m.server.lock.withLock { m.server.manage.rosterCalls }.isEmpty)
            let body = try #require(try Self.sent(m).first)
            let grants = try #require(body["grants"] as? [[String: Any]])
            #expect(Set(grants.compactMap { ($0["granteeUserId"] as? String)?.lowercased() }) == [m.me.lowercased(), m.family.creator.userId.lowercased()])
            #expect(try Self.raw(m).count == 1 && m.kept.isEmpty)
            #expect(try await Self.stillIn(m, [Self.grace(m), ada]).isEmpty)
        }

        /*
         * Ada is removed while Grace has new keys. A link leads to them: they go onto the same list, and the family's key to
         * her as she manages it. None does: nothing is sent, and it says why. Fails if a removal is stopped by keys a link
         * vouches for, or gives a folder's new key to ones nobody vouched for.
         */
        @Test(arguments: [true, false]) func aRemovalTakesOnlyTheNewKeysALinkLeadsTo(linked: Bool) async throws {
            let m = try await Self.family(managing: true)
            defer { m.phone.done() }
            let ada = try await Self.letAdaIn(m)
            let grace = try m.server.replaceKeys(of: FamilyManageTests.graceEmail)
            if !linked { m.server.lock.withLock { m.server.manage.links = [:] } }
            let entry = try #require(try await Self.view(m).members.first { $0.userId.lowercased() == ada })
            let end = try await FamilyManageTests.quickly { try await m.phone.sync.removeMember(m.summary, entry, first: "Ada") { _ in } }
            guard linked else {
                #expect(end == .failed("Grace’s account changed. Press Continue first, then try again."))
                #expect(await m.phone.sync.accountsChanged(m.family.groupId) == [Self.grace(m)], "Continue isn't offered")
                return #expect(Self.raw(m).isEmpty)
            }
            #expect(end == .removed, "\(end)")
            let now = try #require(try m.server.lock.withLock { try m.server.creatorChain() }.roster().members.first { $0.userId.lowercased() == Self.grace(m) })
            #expect(now.signingPublicKey == grace.keys.signingPublicKey)
            let seals = try #require(try Self.sent(m).first?["seals"] as? [[String: Any]])
            #expect(seals.map { ($0["holderUserId"] as? String)?.lowercased() } == [Self.grace(m)])
        }

        /*
         * Removing Grace got no answer, nothing of it is signed, and she replaced her keys: as long as the removal waits,
         * neither her keys go on the list nor Ada, who left, is marked left on one that would take them. Once the server
         * answers, the due work goes on with the removal first, on the list that marks Ada. A folder owed new keys waits with
         * them, and gets them with the removal. Fails if her keys are taken in, which changes the entry the removal was
         * confirmed over and ends it, or if the folder's key change is tried and refused at every check.
         */
        @Test func aWaitingRemovalComesBeforeNewKeys() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let ada = try await Self.letAdaIn(m)
            let due = { try await FamilyManageTests.quickly { try await m.phone.sync.runDue(m.summary) } }
            m.server.lock.withLock { m.server.manage.previewAnswer = (503, ["message": "No."]) }
            #expect(Self.isPending(try await Self.remove(m)))
            _ = try m.server.replaceKeys(of: FamilyManageTests.graceEmail)
            m.server.lock.withLock {
                m.server.manage.rosterCalls = []
                m.server.dueRotations = [m.family.workspaceId]
            }
            #expect(try await due() == FamilySync.DueDone())
            #expect(await !m.phone.sync.hasDue(try await Self.view(m), try await m.phone.sync.members(m.family.groupId)))
            m.server.lock.withLock {
                m.server.departed = [ada]
                m.server.dueMarkLeft = [ada]
            }
            #expect(try await due() == FamilySync.DueDone())
            #expect(m.server.lock.withLock { m.server.manage.rosterCalls }.isEmpty && Self.raw(m).isEmpty)
            #expect(try Self.intents(m).map(\.userId) == [Self.grace(m)])
            m.server.lock.withLock { m.server.manage.previewAnswer = nil }
            #expect(try await due().changed)
            #expect(m.server.lock.withLock { m.server.manage.rosterCalls.isEmpty && m.server.manage.areaRotationCalls.isEmpty } && Self.raw(m).count == 1)
            #expect(try await Self.stillIn(m, [Self.grace(m), ada]).isEmpty)
            #expect(try await m.phone.sync.keptEnds().compactMap(\.cleared) == ["Grace is no longer in Lindqvist family."])
        }

        /*
         * Another manager took Grace out before Continue was pressed for her and Ada, whose keys are the listed ones: nothing
         * is sent, and only Ada is said to have the folders. Fails if Grace is said to be back, or she keeps Ada out.
         */
        @Test func whoeverIsOutByThenIsNotSaidToBeBack() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let ada = try await Self.letAdaIn(m)
            _ = try m.server.replaceKeys(of: FamilyManageTests.graceEmail)
            m.server.lock.withLock { m.server.manage.links = [:] }
            _ = try await FamilyManageTests.quickly { try await m.phone.sync.runDue(m.summary) }
            #expect(await m.phone.sync.accountsChanged(m.family.groupId) == [Self.grace(m)])
            try m.server.replaceKeys(leaving: m.grace.userId)
            m.server.lock.withLock { (m.server.dueFoldIn, m.server.manage.rosterCalls) = ([], []) }
            let grace = FamilyMemberRef(userId: Self.grace(m), email: FamilyManageTests.graceEmail, name: "Grace Hopper")
            #expect(try await m.phone.sync.letBackIn(m.summary, [FamilyMemberRef(userId: ada, email: "ada@example.com", name: "Ada Holt"), grace])
                == .landed(lostRole: [], left: [grace]))
            #expect(m.server.lock.withLock { m.server.manage.rosterCalls }.isEmpty)
            #expect(await m.phone.sync.accountsChanged(m.family.groupId).isEmpty)
        }

        private final class Count: @unchecked Sendable {
            private let lock = NSLock()
            private var held = 0
            func up() { lock.withLock { held += 1 } }
            var now: Int { lock.withLock { held } }
        }

        /* The signing key of this account's own pin of Grace, if any. */
        private static func pinned(_ m: Managed) async -> String? { await m.phone.vault.knownPins()[grace(m)]?.signingPublicKey }

        /* Grace's keys made anew, with no link to them. */
        private static func startsOver(_ m: Managed) throws {
            _ = try m.server.replaceKeys(of: FamilyManageTests.graceEmail)
            m.server.lock.withLock { (m.server.manage.links, m.server.manage.rosterCalls) = ([:], []) }
        }
        private static func ref(_ m: Managed) -> FamilyMemberRef { FamilyMemberRef(userId: grace(m), email: FamilyManageTests.graceEmail, name: "Grace Hopper") }

        /*
         * Grace manages the family and started over; her words were compared over the keys she has now: Continue keeps her a
         * manager, and the same call has the family's key for those keys. Fails if a check counts for nothing, or the seal
         * for her earlier keys stays in use.
         */
        @Test func someoneCheckedStaysAManager() async throws {
            let m = try await Self.family(managing: true)
            defer { m.phone.done() }
            try Self.startsOver(m)
            _ = try await m.phone.vault.theyMatch(try await m.phone.vault.lookup(email: FamilyManageTests.graceEmail))
            #expect(try await m.phone.sync.letBackIn(m.summary, [Self.ref(m)]) == .landed(lostRole: [], left: []))
            let call = try #require(m.server.lock.withLock { m.server.manage.rosterCalls }.first)
            let body = try #require(try JSONSerialization.jsonObject(with: call) as? [String: Any])
            #expect(body["succession"] == nil)
            #expect((body["seals"] as? [[String: Any]])?.map { ($0["holderUserId"] as? String)?.lowercased() } == [Self.grace(m)])
            #expect(try await Self.view(m).members.first { $0.userId.lowercased() == Self.grace(m) }?.roles.contains("members") == true)
        }

        /*
         * Ada left and her account is gone: she isn't looked up, and Grace comes back. Grace's keys can't be looked up: nothing
         * is sent, and it says why, but goes on while this account has checked them already. Whom this account trusts is said
         * to have moved once a pin did, whatever the list came to. Fails if one person's lookup keeps out everybody, or a pin
         * moved and nobody hears.
         */
        @Test func onePersonsLookupKeepsNobodyElseOut() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let ada = FamilyMemberRef(userId: try await Self.letAdaIn(m), email: "ada@example.com", name: "Ada Holt")
            let count = Count()
            let press = { (some: [FamilyMemberRef]) in try await m.phone.sync.letBackIn(m.summary, some) { count.up() } }
            try Self.startsOver(m)
            m.server.lock.withLock {
                (m.server.departed, m.server.dueMarkLeft) = ([ada.userId], [ada.userId])
                (m.server.manage.lookups, m.server.manage.lookupAnswers) = ([], ["ada@example.com": 404])
                m.server.manage.rosterAnswers = [{ (400, ["code": "invalid", "message": "The change was refused."]) }]
            }
            guard case .said = try await press([ada, Self.ref(m)]) else { Issue.record("the refused list wasn't said"); return }
            #expect(count.now == 1)
            #expect(try await press([ada, Self.ref(m)]) == .landed(lostRole: [], left: [ada]))
            #expect(count.now == 1, "nothing more moved")
            #expect(m.server.lock.withLock { m.server.manage.lookups }.contains("ada@example.com") == false)

            for area in try await Self.view(m).areas {
                guard let running = area.rotation else { continue }
                _ = try await m.phone.sync.walk(m.summary.id, WalkTarget(workspaceId: area.workspaceId, rotationId: running.id, nodeId: running.nodeId,
                                                                         targetEpoch: running.targetEpoch))
            }
            try Self.startsOver(m)
            m.server.lock.withLock { m.server.manage.lookupAnswers = [FamilyManageTests.graceEmail: 404] }
            #expect(try await press([Self.ref(m)]) == .said("No."))
            #expect(m.server.lock.withLock { m.server.manage.rosterCalls }.isEmpty)
            m.server.lock.withLock { m.server.manage.lookupAnswers = [:] }
            _ = try await m.phone.vault.theyMatch(try await m.phone.vault.lookup(email: FamilyManageTests.graceEmail))
            m.server.lock.withLock { m.server.manage.lookupAnswers = [FamilyManageTests.graceEmail: 404] }
            #expect(try await press([Self.ref(m)]) == .landed(lostRole: [], left: []))
        }

        /* Grace's words over the keys HushOS serves for her now: They match. */
        private static func theyMatch(_ m: Managed) async throws -> ContactPin {
            try await m.phone.vault.theyMatch(try await m.phone.vault.lookup(email: FamilyManageTests.graceEmail))
        }
        /* Another device of this account's saved the keys HushOS serves for Grace now as hers: this phone hasn't. */
        private static func savedElsewhere(_ m: Managed) async throws -> ContactPin {
            let pin = try await m.phone.vault.lookup(email: FamilyManageTests.graceEmail).contact.pin(verified: true, firstSeen: "added")
            try m.server.editSettings { $0.setPin(pin) }
            return pin
        }

        /*
         * Ada started over too, and Continue is pressed for Grace alone, whose keys this account has checked: that is why
         * nothing is sent, whatever became of Grace's lookup. Fails if her lookup is said to be the reason.
         */
        @Test func whatStopsTheListIsSaidInItsOwnWords() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            _ = try await Self.letAdaIn(m)
            _ = try m.server.replaceKeys(of: "ada@example.com")
            try Self.startsOver(m)
            _ = try await Self.theyMatch(m)
            m.server.lock.withLock { m.server.manage.lookupAnswers = [FamilyManageTests.graceEmail: 404] }
            #expect(try await m.phone.sync.letBackIn(m.summary, [Self.ref(m)]) == .said(ManageWords.accountChanged("Ada")))
            #expect(m.server.lock.withLock { m.server.manage.rosterCalls }.isEmpty)
        }

        /*
         * Which reason is said when a list can't be signed: a failed lookup only when the core refused for a pin and that
         * person's isn't of the keys served. Fails if a failed lookup hides another reason, or somebody else's pin.
         */
        @Test func aFailedLookupIsSaidOnlyWhereItIsTheReason() {
            let failed = [FamilySync.FailedLookup(id: "ada", error: ContactError.message("Ada's"), pinned: "a1"),
                          FamilySync.FailedLookup(id: "grace", error: ContactError.message("Grace's"), pinned: "g1")]
            func said(_ refusal: String, _ failed: [FamilySync.FailedLookup], _ served: [String: String]) -> ContactError? {
                FamilySync.lookupToSay(refusal, failed, served: { served[$0] }) as? ContactError
            }
            let refusal = "These are not the keys whose words were checked."
            #expect(said(refusal, failed, ["ada": "a1", "grace": "g2"]) == .message("Grace's"))
            #expect(said("Check their words first.", failed, ["ada": "a2", "grace": "g1"]) == .message("Ada's"))
            #expect(said(refusal, failed, ["ada": "a1", "grace": "g1"]) == nil)
            #expect(said("Only a manager can.", failed, [:]) == nil)
            #expect(said(refusal, [FamilySync.FailedLookup(id: "grace", error: ContactError.message("Grace's"), pinned: nil)], [:]) == .message("Grace's"))
        }

        /*
         * Grace's new keys are saved as hers and this phone can't note it: Continue stops there, nothing is sent, and the
         * next press goes on. Nor is a list signed over a pin of keys this phone hasn't taken for hers, saved on another
         * device, while hers can't be looked up. Fails if either passes for a lookup that may be left out.
         */
        @Test func aPinThisPhoneDoesNotHoldStopsContinue() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let (moves, full) = (Count(), Count())
            let press = { try await m.phone.sync.letBackIn(m.summary, [Self.ref(m)]) { moves.up() } }
            try Self.startsOver(m)
            let guarded = await m.phone.vault.contactGuard
            var filling = guarded
            filling.signedIn = { full.now == 0 }
            await m.phone.vault.adopt(guard: filling)
            m.server.lock.withLock { m.server.beforePut = { full.up() } }
            await #expect(throws: GuardError.unsaved) { _ = try await press() }
            #expect(full.now == 1 && moves.now == 1)
            #expect(m.server.lock.withLock { m.server.manage.rosterCalls }.isEmpty)
            await m.phone.vault.adopt(guard: guarded)
            #expect(try await press() == .landed(lostRole: [], left: []))

            try Self.startsOver(m)
            _ = try await Self.savedElsewhere(m)
            m.server.lock.withLock { m.server.manage.lookupAnswers = [FamilyManageTests.graceEmail: 404] }
            await #expect(throws: (any Error).self) { _ = try await press() }
            #expect(m.server.lock.withLock { m.server.manage.rosterCalls }.isEmpty)
        }

        /*
         * They match on Grace's words, and she starts over again before the list is signed: nothing moves and nothing is
         * sent, also when another device's Continue has made the newer keys this account's. Served the checked ones, she
         * comes back without another lookup. Fails if keys nobody looked at come in under a check of other ones.
         */
        @Test func aCheckLetsBackInOnlyTheKeysChecked() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let moves = Count()
            let back = { (pin: ContactPin) in try await m.phone.sync.letBackIn(m.summary, [Self.ref(m)], checked: pin) { moves.up() } }
            try Self.startsOver(m)
            let checked = try await Self.theyMatch(m)
            try Self.startsOver(m)
            #expect(try await back(checked) == .otherKeys)
            #expect(await Self.pinned(m) == checked.signingPublicKey)
            let newer = try await Self.savedElsewhere(m)
            #expect(try await back(checked) == .otherKeys)
            #expect(m.server.lock.withLock { m.server.manage.rosterCalls }.isEmpty)
            m.server.lock.withLock { (m.server.manage.lookups, m.server.manage.lookupAnswers) = ([], [FamilyManageTests.graceEmail: 404]) }
            #expect(try await back(newer) == .landed(lostRole: [], left: []))
            #expect(m.server.lock.withLock { m.server.manage.lookups }.isEmpty && moves.now == 0)
        }

        /*
         * Another manager's list marks Grace left between this phone's read of the list and what is due: read again, she is
         * out and keeps the pin she had. Fails if the two are taken for one state, in which she is neither.
         */
        @Test func whoLeftIsReadForTheListAccepted() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            try Self.startsOver(m)
            let before = await Self.pinned(m)
            m.server.lock.withLock {
                m.server.afterRosters = { [server = m.server, grace = m.grace.userId] in
                    _ = try? server.replaceKeys(leaving: grace)
                    server.lock.withLock { (server.dueFoldIn, server.manage.rosterCalls) = ([], []) }
                }
            }
            #expect(try await m.phone.sync.letBackIn(m.summary, [Self.ref(m)]) == .landed(lostRole: [], left: [Self.ref(m)]))
            #expect(await Self.pinned(m) == before)
            #expect(m.server.lock.withLock { m.server.manage.rosterCalls }.isEmpty)
        }

        /* The session ended as Continue read the family: thrown, for the app to look at the session. Fails if it is only said on the page. */
        @Test func aSessionThatEndedInContinuesSyncIsThrown() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            try Self.startsOver(m)
            m.server.unauthorized = true
            do {
                Issue.record("Continue went on after a 401: \(try await m.phone.sync.letBackIn(m.summary, [Self.ref(m)]))")
            } catch {
                #expect(endsSession(error))
            }
        }

        /*
         * The list landed and the family can't be read after it: nobody is said to be back, or to have left. One that got no
         * answer is said to be saved here. Fails if either is guessed, or a saved change reads like a refused one.
         */
        @Test func whoIsBackIsNeverGuessed() async throws {
            let unsent = try await Self.family()
            defer { unsent.phone.done() }
            try Self.startsOver(unsent)
            unsent.server.lock.withLock {
                unsent.server.manage.rosterAnswers = Array(repeating: { (503, ["message": "Unavailable."]) }, count: 20)
            }
            let end = try await FamilyManageTests.quickly { try await unsent.phone.sync.letBackIn(unsent.summary, [Self.ref(unsent)]) }
            guard case .said(let words) = end else { Issue.record("no answer passed for one"); return }
            #expect(words.hasPrefix("Saved on this device. "), "\(words)")

            let m = try await Self.family()
            defer { m.phone.done() }
            try Self.startsOver(m)
            m.server.lock.withLock {
                m.server.manage.rosterAnswers = [{ [server = m.server] in server.lock.withLock { server.rostersFail = true }; return nil }]
            }
            #expect(try await m.phone.sync.letBackIn(m.summary, [Self.ref(m)]) == .unconfirmed)
        }

        /*
         * Continue goes by one whole answer of who left, and only for a manager. Fails if a list goes out that may leave a
         * departure off, or whoever manages the family no more is told to look at their connection.
         */
        @Test func continueWaitsForAWholeAnswerAndAManager() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let ada = try await Self.letAdaIn(m)
            _ = try m.server.replaceKeys(of: FamilyManageTests.graceEmail)
            m.server.lock.withLock {
                (m.server.manage.links, m.server.manage.rosterCalls) = ([:], [])
                (m.server.departed, m.server.dueMarkLeft) = ([ada], [ada])
            }
            let grace = FamilyMemberRef(userId: Self.grace(m), email: FamilyManageTests.graceEmail, name: "Grace Hopper")
            Self.withoutDue(m, ["markLeft"])
            await #expect(throws: GroupsAPIError.self) { _ = try await m.phone.sync.letBackIn(m.summary, [grace]) }
            #expect(m.server.lock.withLock { m.server.manage.rosterCalls }.isEmpty)
            try m.server.creatorSetsRoles([m.me.lowercased(): []])
            m.server.lock.withLock { m.server.manage.rosterCalls = [] }
            Self.withoutDue(m, ["markLeft", "foldIn"])
            let before = await Self.pinned(m)
            #expect(try await m.phone.sync.letBackIn(m.summary, [grace]) == .said(PolicyWords.managersOnly))
            #expect(await Self.pinned(m) == before)
            #expect(m.server.lock.withLock { m.server.manage.rosterCalls }.isEmpty && Self.raw(m).isEmpty)
        }

        /*
         * Grace started her account over, and a manager confirmed her removal, which got no answer: she isn't offered Continue
         * while it waits, one pressed before that changes nothing, and the removal then goes on. Fails if Continue takes her
         * keys in, which ends the removal without a word, or moves this account's own pin of her.
         */
        @Test func aWaitingRemovalComesBeforeContinue() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let due = { try await FamilyManageTests.quickly { try await m.phone.sync.runDue(m.summary) } }
            _ = try m.server.replaceKeys(of: FamilyManageTests.graceEmail)
            m.server.lock.withLock { m.server.manage.links = [:] }
            #expect(try await due() == FamilySync.DueDone())
            #expect(await m.phone.sync.accountsChanged(m.family.groupId) == [Self.grace(m)])
            m.server.lock.withLock { m.server.manage.previewAnswer = (503, ["message": "No."]) }
            #expect(Self.isPending(try await Self.remove(m)))
            m.server.lock.withLock { m.server.manage.rosterCalls = [] }
            #expect(await m.phone.sync.accountsChanged(m.family.groupId).isEmpty)
            let grace = FamilyMemberRef(userId: Self.grace(m), email: FamilyManageTests.graceEmail, name: "Grace Hopper")
            let before = await Self.pinned(m)
            #expect(try await m.phone.sync.letBackIn(m.summary, [grace]) == .said(ManageWords.earlierWaiting(m.summary.name)))
            #expect(await Self.pinned(m) == before)
            #expect(m.server.lock.withLock { m.server.manage.rosterCalls }.isEmpty && Self.raw(m).isEmpty)
            #expect(try Self.intents(m).map(\.userId) == [Self.grace(m)])
            m.server.lock.withLock { m.server.manage.previewAnswer = nil }
            #expect(try await due().changed)
            #expect(try await Self.stillIn(m, [Self.grace(m)]).isEmpty)
        }

        /*
         * Two removals wait, and the second one's person has new keys: hers goes first, since a list without only the other
         * would have to take them in, also when the first is pressed again. Fails if either is refused, or if her keys go on
         * a list.
         */
        @Test func ofTwoRemovalsTheOneWithNewKeysGoesFirst() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let ada = try await Self.letAdaIn(m)
            let entry = try #require(try await Self.view(m).members.first { $0.userId.lowercased() == ada })
            m.server.lock.withLock { m.server.manage.previewAnswer = (503, ["message": "No."]) }
            #expect(Self.isPending(try await FamilyManageTests.quickly { try await m.phone.sync.removeMember(m.summary, entry, first: "Ada") { _ in } }))
            #expect(Self.isPending(try await Self.remove(m)))
            _ = try m.server.replaceKeys(of: FamilyManageTests.graceEmail)
            m.server.lock.withLock {
                m.server.manage.previewAnswer = nil
                m.server.manage.rosterCalls = []
            }
            #expect(Self.isPending(try await FamilyManageTests.quickly { try await m.phone.sync.removeMember(m.summary, entry, first: "Ada") { _ in } }))
            #expect(Self.raw(m).isEmpty)
            // Pressing puts one last: Ada's is the first kept again.
            m.server.lock.withLock { m.server.manage.previewAnswer = (503, ["message": "No."]) }
            #expect(Self.isPending(try await Self.remove(m)))
            m.server.lock.withLock { m.server.manage.previewAnswer = nil }
            #expect(try Self.intents(m).map(\.userId) == [ada, Self.grace(m)])
            let next = try await Self.relaunched(m)
            #expect(next.said == ["Grace is no longer in Lindqvist family.", "Ada is no longer in Lindqvist family."], "\(next.said)")
            #expect(m.server.lock.withLock { m.server.manage.rosterCalls }.isEmpty && Self.raw(m).count == 2)
        }

        /*
         * Grace and Ada are both being removed and both have new keys, so each waits for the other. After three days both are
         * let go of and said; removed again, one after the other, both go. Fails if the second try runs into the same wait.
         */
        @Test func twoWhoWaitedForEachOtherCanBeRemovedAgain() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let ada = try await Self.letAdaIn(m)
            let adas: () async throws -> RemovalEnd = {
                let entry = try #require(try await Self.view(m).members.first { $0.userId.lowercased() == ada })
                return try await FamilyManageTests.quickly { try await m.phone.sync.removeMember(m.summary, entry, first: "Ada") { _ in } }
            }
            m.server.lock.withLock { m.server.manage.previewAnswer = (503, ["message": "No."]) }
            #expect(Self.isPending(try await Self.remove(m)))
            #expect(Self.isPending(try await adas()))
            m.server.lock.withLock { m.server.manage.previewAnswer = nil }
            _ = try m.server.replaceKeys(of: FamilyManageTests.graceEmail)
            _ = try m.server.replaceKeys(of: "ada@example.com")
            let waiting = try await Self.relaunched(m)
            #expect(try waiting.said.isEmpty && Self.intents(m).count == 2 && Self.raw(m).isEmpty)
            let later = Date().addingTimeInterval(3 * 24 * 60 * 60 + 60)
            let next = try await FamilySync.$clock.withValue({ later }) { try await Self.relaunched(m) }
            #expect(Set(next.said) == Set(["Grace", "Ada"].map { "\($0) wasn’t removed from Lindqvist family. Remove them again if you still want to." }))
            #expect(try await Self.remove(m) == .removed)
            #expect(try await adas() == .removed)
            #expect(try await Self.stillIn(m, [Self.grace(m), ada]).isEmpty)
        }

        /*
         * The same, with only Ada's kept too long, after Grace's in the file: hers is let go of first, and Grace goes in the
         * same opening. Fails if Grace waits for one that isn't made any more.
         */
        @Test func ofTwoThatWaitTheOneKeptTooLongMakesWay() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let ada = try await Self.letAdaIn(m)
            let entry = try #require(try await Self.view(m).members.first { $0.userId.lowercased() == ada })
            m.server.lock.withLock { m.server.manage.previewAnswer = (503, ["message": "No."]) }
            #expect(Self.isPending(try await Self.remove(m)))
            #expect(Self.isPending(try await FamilyManageTests.quickly { try await m.phone.sync.removeMember(m.summary, entry, first: "Ada") { _ in } }))
            m.server.lock.withLock { m.server.manage.previewAnswer = nil }
            _ = try m.server.replaceKeys(of: FamilyManageTests.graceEmail)
            _ = try m.server.replaceKeys(of: "ada@example.com")
            var adas = try #require(try Self.intents(m).last)
            adas.at = try #require(adas.at) - 3 * 24 * 60 * 60 - 60
            try m.phone.records.keepRemoval(userId: m.me, groupId: m.family.groupId, adas)
            #expect(try Self.intents(m).map(\.userId) == [Self.grace(m), ada])
            let said = try await Self.relaunched(m).said
            #expect(said == ["Ada wasn’t removed from Lindqvist family. Remove them again if you still want to.", "Grace is no longer in Lindqvist family."], "\(said)")
        }

        /*
         * Sam's own keys are new since the member list was made, and Grace manages the family: his go on the list first, hers
         * never do, and she is stopped managing and removed. Where taking his in gets no answer it goes on at the next
         * opening. Fails if a change of roles his listed keys can't sign ends the removal.
         */
        @Test(arguments: [true, false]) func onesOwnNewKeysGoBeforeStoppingSomeoneManaging(answered: Bool) async throws {
            let m = try await Self.family(managing: true)
            defer { m.phone.done() }
            _ = try m.server.replaceOwnKeys()
            _ = try m.server.replaceKeys(of: FamilyManageTests.graceEmail)
            let end: RemovalEnd
            if answered {
                end = try await Self.remove(m, demote: true)
                #expect(end == .removed, "\(end)")
            } else {
                m.server.lock.withLock { m.server.manage.rosterAnswers = Array(repeating: { (503, ["message": "No."]) }, count: 4) }
                end = try await Self.remove(m, demote: true)
                #expect(Self.isPending(end), "\(end)")
                #expect(try Self.intents(m).map(\.userId) == [Self.grace(m)])
                m.server.lock.withLock { m.server.manage.rosterAnswers = [] }
                let said = try await Self.relaunched(m).said
                #expect(said == ["Grace is no longer in Lindqvist family."], "\(said)")
            }
            #expect(try await !Self.isIn(m))
            #expect(m.server.lock.withLock { m.server.dueFoldIn }.allSatisfy { $0 != m.me.lowercased() })
        }

        /* The server's no to that call ends it, pressed or going on by itself. Fails if it is said to go on for ever. */
        @Test(arguments: [true, false]) func aNoToOnesOwnNewKeysEndsTheRemoval(pressed: Bool) async throws {
            let m = try await Self.family(managing: true)
            defer { m.phone.done() }
            _ = try m.server.replaceOwnKeys()
            m.server.lock.withLock {
                m.server.manage.previewAnswer = pressed ? nil : (503, ["message": "No."])
                m.server.manage.rosterAnswers = [{ (403, ["code": "forbidden", "message": "Managers only."]) }]
            }
            let end = try await Self.remove(m, demote: true)
            m.server.lock.withLock { m.server.manage.previewAnswer = nil }
            if pressed {
                #expect(end == .failed("Only someone who manages the family can do that."))
                // Whatever route 3 names by then.
                let server = m.server
                server.lock.withLock {
                    server.manage.rosterAnswers = [{
                        server.lock.withLock { server.dueFoldIn = [] }
                        return (403, ["code": "forbidden", "message": "Managers only."])
                    }]
                }
                #expect(try await Self.remove(m, demote: true) == .failed("Only someone who manages the family can do that."))
                // One that somebody else has to finish first is said on the sheet too, never as going on.
                server.lock.withLock {
                    server.dueFoldIn = [m.me.lowercased()]
                    server.manage.rosterAnswers = [{ (409, ["code": "succession-due", "message": "No."]) }]
                }
                #expect(try await Self.remove(m, demote: true) == .failed("A manager needs to finish an earlier change first. Try again later."))
                #expect(Self.raw(m).isEmpty)
            } else {
                #expect(Self.isPending(end), "\(end)")
                let next = try await Self.relaunched(m)
                #expect(next.said == ["Grace wasn’t removed from \(m.summary.name)."])
                #expect(try await Self.isIn(m, on: next.phone))
                next.phone.done()
            }
            #expect(try Self.intents(m).isEmpty)
        }

        /* An opening that can't read the family once a call was sent. */
        private static func landsUnread(_ m: Managed) async throws {
            let (server, calls) = (m.server, "/api/groups/\(m.family.groupId)/")
            server.lock.withLock {
                server.manage.beforeAnswer = { method, path in
                    guard method != "GET", path.hasPrefix(calls) else { return }
                    server.lock.withLock { server.rostersFail = true }
                }
            }
            let landed = try await m.family.phone(server, records: m.phone.records, guards: m.phone.guards)
            _ = try await view(m, on: landed)
            _ = try? await FamilyManageTests.quickly { try await landed.sync.resumeOutbox(m.family.groupId, names: [:]) }
            landed.done()
            server.lock.withLock { (server.rostersFail, server.manage.beforeAnswer) = (false, nil) }
            #expect(try m.kept.isEmpty)
            #expect(try intents(m).count == 1)
        }

        /*
         * A page answers in the server's place (a Wi-Fi sign-in, with a 200): nothing landed, so nobody is said to be out,
         * and the same call goes again at the next opening. Fails if the page counts as the server's yes.
         */
        @Test func aPageInTheServersPlaceTakesNobodyOut() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            Self.answers(m, Array(repeating: { _ in (200, Data("<!doctype html><title>Sign in</title>".utf8)) }, count: 8))
            #expect(Self.isPending(try await Self.remove(m)))
            Self.answers(m, [])
            #expect(try await Self.isIn(m, on: m.phone))
            #expect(try m.kept.count == 1)
            let next = try await Self.relaunched(m)
            defer { next.phone.done() }
            #expect(next.said == ["Grace is no longer in \(m.summary.name)."], "\(next.said)")
            #expect(Set(Self.raw(m)).count == 1, "the same call, never one signed again")
        }

        /*
         * That call goes unanswered, pressed once or twice, and the no comes when it is sent again at the next opening:
         * Grace's removal is over and said once. Fails if it goes on over that no, since nothing says the call was the
         * removal's.
         */
        @Test(arguments: [1, 2]) func aNoToOnesOwnNewKeysHeardLaterEndsTheRemoval(presses: Int) async throws {
            let m = try await Self.family(managing: true)
            defer { m.phone.done() }
            _ = try m.server.replaceOwnKeys()
            m.server.lock.withLock { m.server.manage.rosterAnswers = Array(repeating: { (503, ["message": "No."]) }, count: 8) }
            for _ in 0 ..< presses { #expect(Self.isPending(try await Self.remove(m, demote: true))) }
            #expect(try m.kept.count == 1)
            m.server.lock.withLock { m.server.manage.rosterAnswers = [{ (403, ["code": "forbidden", "message": "Managers only."]) }] }
            let next = try await Self.relaunched(m)
            next.phone.done()
            #expect(next.said == ["Grace wasn’t removed from \(m.summary.name)."], "\(next.said)")
            #expect(try Self.intents(m).isEmpty && m.kept.isEmpty)
            let after = try await Self.relaunched(m)
            defer { after.phone.done() }
            // Kept until its notice is closed, and said by nothing else.
            #expect(after.said == next.said, "\(after.said)")
            #expect(try await Self.isIn(m, on: after.phone))
        }

        /*
         * That call lands with nobody waiting, and the family can't be read right after: it is a step of the removal, which
         * goes on at the next opening. Fails if a step passes for the removal itself.
         */
        @Test func onesOwnNewKeysThatLandedUnheardAreAStep() async throws {
            let m = try await Self.family(managing: true)
            defer { m.phone.done() }
            _ = try m.server.replaceOwnKeys()
            m.server.lock.withLock { m.server.manage.rosterAnswers = Array(repeating: { (503, ["message": "No."]) }, count: 4) }
            #expect(Self.isPending(try await Self.remove(m, demote: true)))
            m.server.lock.withLock { m.server.manage.rosterAnswers = [] }
            try await Self.landsUnread(m)
            #expect(try Self.intents(m).first?.landed == false)
            let next = try await Self.relaunched(m)
            defer { next.phone.done() }
            #expect(next.said == ["Grace is no longer in \(m.summary.name)."], "\(next.said)")
            #expect(try await !Self.isIn(m, on: next.phone))
        }

        /*
         * Both have new keys, and Ada's entry isn't the one her removal was confirmed over any more: hers is let go of first,
         * and Grace is removed in the same opening. Fails if Grace waits for one that isn't made any more.
         */
        @Test func ofTwoThatWaitTheOneNobodyConfirmedMakesWay() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let ada = try await Self.letAdaIn(m)
            let entry = try #require(try await Self.view(m).members.first { $0.userId.lowercased() == ada })
            m.server.lock.withLock { m.server.manage.previewAnswer = (503, ["message": "No."]) }
            #expect(Self.isPending(try await Self.remove(m)))
            #expect(Self.isPending(try await FamilyManageTests.quickly { try await m.phone.sync.removeMember(m.summary, entry, first: "Ada") { _ in } }))
            m.server.lock.withLock { m.server.manage.previewAnswer = nil }
            try m.server.creatorSetsRoles([ada: [.billing]])
            _ = try m.server.replaceKeys(of: FamilyManageTests.graceEmail)
            _ = try m.server.replaceKeys(of: "ada@example.com")
            let said = try await Self.relaunched(m).said
            #expect(said == ["Ada wasn’t removed from Lindqvist family. Remove them again if you still want to.", "Grace is no longer in Lindqvist family."], "\(said)")
            #expect(try await Self.stillIn(m, [Self.grace(m), ada]) == [ada])
        }

        /*
         * Grace leaves by herself while her removal waits: marking her left is the removal, and she is said to be out. A leave
         * the pause meets first is marked at the next look. Fails if the manager is told to try again for something done.
         */
        @Test(arguments: [true, false]) func whoeverLeavesMeanwhileIsOut(waiting: Bool) async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let (server, grace) = (m.server, Self.grace(m))
            let leaves = { @Sendable in server.lock.withLock { server.departed = [grace]; server.dueMarkLeft = [grace] } }
            if waiting {
                server.lock.withLock { server.manage.previewAnswer = (503, ["message": "No."]) }
                #expect(Self.isPending(try await Self.remove(m)))
                server.lock.withLock { server.manage.previewAnswer = nil }
                leaves()
                server.lock.withLock { server.manage.pauseAnswer = (409, ["code": "members-changed", "message": "They aren’t in this family any more."]) }
            } else {
                let once = Once()
                server.lock.withLock {
                    server.manage.pauseAnswer = (409, ["code": "members-changed", "message": "They aren’t in this family any more."])
                    server.manage.beforeAnswer = { method, path in if path.hasSuffix("/hold"), once.first() { leaves() } }
                }
                #expect(Self.isPending(try await Self.remove(m)))
            }
            let said = try await Self.relaunched(m).said
            #expect(said == ["Grace is no longer in Lindqvist family."], "\(said)")
            #expect(try Self.intents(m).isEmpty)
        }

        /*
         * The list marking her left lands with its answer lost, and the next opening hears of it: she is said to be out, once.
         * Fails if the removal is let go of with nobody told.
         */
        @Test func aLeavingThatLandedUnheardIsSaidOnce() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let (server, grace) = (m.server, Self.grace(m))
            server.lock.withLock { server.manage.previewAnswer = (503, ["message": "No."]) }
            #expect(Self.isPending(try await Self.remove(m)))
            server.lock.withLock {
                server.manage.previewAnswer = nil
                (server.departed, server.dueMarkLeft) = ([grace], [grace])
                server.manage.rosterAnswers = Array(repeating: { (503, ["message": "No."]) }, count: 3)
            }
            let looked = try await Self.relaunched(m)
            looked.phone.done()
            #expect(looked.said.isEmpty, "\(looked.said)")
            #expect(try m.kept.count == 1)
            // Heard of by the next change of the family, before any opening goes on with removals: it is over at once.
            let changing = try await m.family.phone(m.server, records: m.phone.records, guards: m.phone.guards)
            _ = try await Self.view(m, on: changing)
            _ = try? await FamilyManageTests.quickly { try await changing.sync.replaceKeys(m.summary, workspaceId: m.family.workspaceId) }
            changing.done()
            #expect(try Self.intents(m).isEmpty)
            let next = try await Self.relaunched(m)
            defer { next.phone.done() }
            #expect(next.said == ["Grace is no longer in Lindqvist family."], "\(next.said)")
        }

        /*
         * Her removal, or a list marking her left, lands with nobody waiting, and the family can't be read right after: what
         * became of it is said at the next opening that reads it, once. Fails if it is let go of before.
         */
        @Test(arguments: [true, false]) func aRemovalThatLandedIsSaidOnceTheFamilyIsRead(byItsOwnCall: Bool) async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let (server, grace) = (m.server, Self.grace(m))
            if byItsOwnCall {
                Self.answers(m, Array(repeating: Self.noAnswer, count: 3))
                #expect(Self.isPending(try await Self.remove(m)))
            } else {
                server.lock.withLock { server.manage.previewAnswer = (503, ["message": "No."]) }
                #expect(Self.isPending(try await Self.remove(m)))
                server.lock.withLock {
                    server.manage.previewAnswer = nil
                    (server.departed, server.dueMarkLeft) = ([grace], [grace])
                    server.manage.rosterAnswers = Array(repeating: { (503, ["message": "No."]) }, count: 3)
                }
                let looked = try await Self.relaunched(m)
                looked.phone.done()
            }
            try await Self.landsUnread(m)
            let next = try await Self.relaunched(m)
            next.phone.done()
            #expect(next.said == ["Grace is no longer in \(m.summary.name)."], "\(next.said)")
            let after = try await Self.relaunched(m)
            defer { after.phone.done() }
            // Kept until its notice is closed, and said by nothing else.
            #expect(after.said == next.said, "\(after.said)")
            #expect(try Self.intents(m).isEmpty)
        }

        /*
         * Removed for good by nobody: what a no only somebody else can mend says is why, not to press again.
         */
        @Test(arguments: [
            ("last-holder", "Let someone else manage the family first."), ("organizer", "Make someone else the organizer first."),
            ("root-mid-rotation", "A family folder is stuck in a key change. Contact the server’s operator."),
            ("too-large", "That change is too large for this server."),
        ]) func aNoOnlySomebodyElseCanMendSaysWhy(code: String, why: String) async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            m.server.lock.withLock { m.server.manage.previewAnswer = (503, ["message": "No."]) }
            #expect(Self.isPending(try await Self.remove(m)))
            m.server.lock.withLock { m.server.manage.previewAnswer = nil }
            Self.answers(m, [answering(409, ["code": code, "message": "No."])])
            let next = try await Self.relaunched(m)
            defer { next.phone.done() }
            #expect(next.said == ["Grace wasn’t removed from \(m.summary.name). \(why)"])
        }

        /*
         * A removal goes on with the due work, and what is due after it gets no answer: the family is read again all the same.
         * Fails if the page keeps showing her.
         */
        @Test func aRemovalShowsWhateverBecomesOfTheRest() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            m.server.lock.withLock { m.server.manage.previewAnswer = (503, ["message": "No."]) }
            #expect(Self.isPending(try await Self.remove(m)))
            _ = try m.server.replaceKeys(of: FamilyManageTests.graceEmail)
            m.server.lock.withLock { m.server.manage.previewAnswer = nil }
            let server = m.server
            let detail = "/api/groups/\(m.family.groupId)"
            server.lock.withLock {
                server.manage.beforeAnswer = { method, path in
                    if method == "GET", path == detail, !Self.raw(m).isEmpty { server.lock.withLock { server.detailFails = true } }
                }
            }
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.runDue(m.summary) }.changed)
        }

        /*
         * The due work marks Ada left, or takes Grace's new keys in, and the next look at what is due gets no answer: what landed
         * is told, so the family is read again. Fails if the page keeps the members as they were.
         */
        @Test(arguments: [true, false]) func whatLandedShowsWhateverBecomesOfTheRest(leaving: Bool) async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let server = m.server
            if leaving {
                let ada = try await Self.letAdaIn(m)
                server.lock.withLock { (server.departed, server.dueMarkLeft) = ([ada], [ada]) }
            } else {
                _ = try server.replaceKeys(of: FamilyManageTests.graceEmail)
            }
            let detail = "/api/groups/\(m.family.groupId)"
            server.lock.withLock {
                server.manage.rosterCalls = []
                server.manage.beforeAnswer = { method, path in
                    if method == "GET", path == detail, !server.lock.withLock({ server.manage.rosterCalls }).isEmpty { server.lock.withLock { server.detailFails = true } }
                }
            }
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.runDue(m.summary) }.changed)
            #expect(server.lock.withLock { server.manage.rosterCalls }.count == 1)
        }

        /*
         * Ada left, and Grace is removed, pressed just now. What the server says of the family leaves out who left, whose keys are
         * other ones, or all that is due, or is another page's answer: the removal waits with nothing sent, and lands once the
         * server says it. Fails if it is read as "nobody left", or a removal just confirmed is given up over it.
         */
        @Test(arguments: ["markLeft", "foldIn", "due", "page", "junk"]) func whoLeftIsNeverNobodyUnlessTheServerSaysSo(leftOut: String) async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let (server, ada) = (m.server, try await Self.letAdaIn(m))
            let entry = try await Self.entry(m)
            server.lock.withLock {
                server.manage.rosterCalls = []
                (server.departed, server.dueMarkLeft) = ([ada], [ada])
                server.detailRow = { detail in
                    var due = detail["due"] as? [String: Any] ?? [:]
                    switch leftOut {
                    case "due": detail["due"] = nil
                    case "page": detail = [:]
                    case "junk":
                        due["markLeft"] = ["somebody"]
                        detail["due"] = due
                    default:
                        due[leftOut] = nil
                        detail["due"] = due
                    }
                }
            }
            let end = try await Self.remove(m, as: entry)
            #expect(Self.isPending(end), "\(end)")
            #expect(server.lock.withLock { server.manage.rosterCalls }.isEmpty && Self.raw(m).isEmpty)
            server.lock.withLock { server.detailRow = nil }
            let next = try await Self.relaunched(m)
            defer { next.phone.done() }
            #expect(next.said == ["Grace is no longer in \(m.summary.name)."], "\(next.said)")
            #expect(try await Self.stillIn(m, [Self.grace(m), ada], on: next.phone).isEmpty)
        }

        /*
         * Maya manages the family no more and presses Remove on a page from before: refused in the server's words, and over.
         * Fails if it is said to go on by itself, because nobody but a manager is told who left.
         */
        @Test func whoeverManagesNoMoreIsRefusedAtOnce() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let entry = try await Self.entry(m)
            try m.server.creatorSetsRoles([m.me.lowercased(): []])
            m.server.lock.withLock {
                m.server.manage.previewAnswer = (403, ["code": "forbidden", "message": "Managers only."])
                m.server.detailRow = { detail in
                    var due = detail["due"] as? [String: Any] ?? [:]
                    (due["markLeft"], due["foldIn"]) = (nil, nil)
                    detail["due"] = due
                }
            }
            let end = try await Self.remove(m, as: entry)
            guard case .failed = end else { Issue.record("\(end)"); return }
            #expect(try Self.intents(m).isEmpty && Self.raw(m).isEmpty)
        }

        /*
         * A folder is owed a new key, and what the server says leaves out that Grace's own keys are new: the folder waits. Fails
         * if its new key goes out under the keys she had.
         */
        @Test func aFolderWaitsWhereWhoseKeysAreNewIsLeftOut() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let server = m.server
            _ = try server.replaceKeys(of: FamilyManageTests.graceEmail)
            server.lock.withLock {
                (server.manage.rosterCalls, server.manage.callBodies) = ([], [])
                server.dueRotations = [m.family.workspaceId]
                server.detailRow = { detail in
                    var due = detail["due"] as? [String: Any] ?? [:]
                    due["foldIn"] = nil
                    detail["due"] = due
                }
            }
            #expect(try await !FamilyManageTests.quickly { try await m.phone.sync.runDue(m.summary) }.changed)
            #expect(server.lock.withLock { server.manage.callBodies.isEmpty && server.manage.rosterCalls.isEmpty })
        }

        /* `person`'s removal kept with nothing signed: its first question gets no answer. */
        private static func keptUnsigned(_ m: Managed, _ person: String, _ first: String) async throws {
            let entry = try #require(try await view(m).members.first { $0.userId.lowercased() == person })
            m.server.lock.withLock { m.server.manage.previewAnswer = (503, ["message": "No."]) }
            #expect(isPending(try await FamilyManageTests.quickly { try await m.phone.sync.removeMember(m.summary, entry, first: first) { _ in } }))
            m.server.lock.withLock { m.server.manage.previewAnswer = nil }
        }
        private static func withoutDue(_ m: Managed, _ keys: [String]) {
            m.server.lock.withLock {
                m.server.detailRow = { detail in
                    var due = detail["due"] as? [String: Any] ?? [:]
                    for key in keys { due[key] = nil }
                    detail["due"] = due
                }
            }
        }

        /*
         * Two removals wait, and Maya manages the family no more: both end, and are said, though nobody tells her whose keys
         * are new. Fails if they stay, and go on by themselves should she manage it again.
         */
        @Test func removalsOfWhoeverManagesNoMoreAllEnd() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let ada = try await Self.letAdaIn(m)
            try await Self.keptUnsigned(m, Self.grace(m), "Grace")
            try await Self.keptUnsigned(m, ada, "Ada")
            try m.server.creatorSetsRoles([m.me.lowercased(): []])
            m.server.lock.withLock { m.server.manage.rosterCalls = [] }
            Self.withoutDue(m, ["markLeft", "foldIn"])
            let next = try await Self.relaunched(m)
            defer { next.phone.done() }
            #expect(Set(next.said) == ["Grace wasn’t removed from \(m.summary.name).", "Ada wasn’t removed from \(m.summary.name)."], "\(next.said)")
            #expect(try Self.intents(m).isEmpty && m.server.lock.withLock { m.server.manage.rosterCalls }.isEmpty)
        }

        /*
         * Two removals wait behind a third whose call lands at this opening, and whose keys are new can't be learnt: what landed
         * is told, and the two wait on. Fails if the opening throws it away over the question it couldn't get answered.
         */
        @Test func whatLandedIsToldThoughTheRemovalsWait() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let (server, ada) = (m.server, try await Self.letAdaIn(m))
            let ben = try await onLargeStack { try FamilyPerson() }
            server.waiting(ben, email: "ben@example.com", name: "Ben Okri")
            let waiting = try #require(try await m.phone.sync.waitingToJoin(m.family.groupId).first { $0.userId == ben.userId.lowercased() })
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.letIn(m.summary, waiting) } == .landed)
            try await Self.keptUnsigned(m, ada, "Ada")
            try await Self.keptUnsigned(m, ben.userId.lowercased(), "Ben")
            Self.answers(m, Array(repeating: Self.noAnswer, count: 3))
            #expect(Self.isPending(try await Self.remove(m)))
            let call = try #require(try m.phone.records.outboxList(userId: m.me, groupId: m.family.groupId).first).outboxId
            Self.withoutDue(m, ["foldIn"])
            let next = try await Self.relaunched(m)
            next.phone.done()
            #expect(next.ends[call] == .landed, "\(next.ends)")
            #expect(try Set(Self.intents(m).map(\.userId)).isSuperset(of: [ada, ben.userId.lowercased()]))
            server.lock.withLock { server.detailRow = nil }
            let last = try await Self.relaunched(m)
            defer { last.phone.done() }
            #expect(try Self.intents(m).isEmpty)
            #expect(Set(next.said + last.said).isSuperset(of: ["Ada is no longer in \(m.summary.name).", "Ben is no longer in \(m.summary.name)."]), "\(last.said)")
        }

        /*
         * Maya's keys are new since the list was made, and the question for them is answered by another page (a Wi-Fi's) as she
         * removes Grace: it waits and goes on once HushOS answers. Fails if a removal just confirmed is given up over it.
         */
        @Test func aRemovalWaitsWhereAnotherPageAnswersForOnesKeys() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let server = m.server
            _ = try server.replaceOwnKeys()
            let entry = try await Self.entry(m)
            server.lock.withLock { server.identityAnswer = (200, [:]) }
            let end = try await Self.remove(m, as: entry)
            #expect(Self.isPending(end), "\(end)")
            #expect(Self.raw(m).isEmpty)
            server.lock.withLock { server.identityAnswer = nil }
            let next = try await Self.relaunched(m)
            defer { next.phone.done() }
            #expect(next.said == ["Grace is no longer in \(m.summary.name)."], "\(next.said)")
        }

        /*
         * Grace left by herself while her removal waits; the list marking her left lands, and nothing of the family can be read
         * after it: she is out, and said to be. Fails if the next opening lets go of it in silence.
         */
        @Test func aLeavingThatLandedIsSaidWhateverCanBeReadAfter() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let (server, grace) = (m.server, Self.grace(m))
            server.lock.withLock { server.manage.previewAnswer = (503, ["message": "No."]) }
            #expect(Self.isPending(try await Self.remove(m)))
            let family = "/api/groups/\(m.family.groupId)"
            server.lock.withLock {
                server.manage.previewAnswer = nil
                (server.departed, server.dueMarkLeft) = ([grace], [grace])
                server.manage.rosterCalls = []
                server.manage.beforeAnswer = { method, path in
                    if method == "GET", path.hasPrefix(family), !server.lock.withLock({ server.manage.rosterCalls }).isEmpty {
                        server.lock.withLock { (server.detailFails, server.rostersFail) = (true, true) }
                    }
                }
            }
            let looked = try await Self.relaunched(m)
            looked.phone.done()
            #expect(server.lock.withLock { server.manage.rosterCalls }.count == 1)
            server.lock.withLock { (server.manage.beforeAnswer, server.detailFails, server.rostersFail) = (nil, false, false) }
            let next = try await Self.relaunched(m)
            defer { next.phone.done() }
            #expect(next.said == ["Grace is no longer in \(m.summary.name)."], "\(next.said)")
            #expect(try Self.intents(m).isEmpty)
        }

        /*
         * A removal landed with nobody waiting and the family unread, and Maya manages it no more by the next look: Grace is said
         * to be out, or, let in again since, nothing is. Fails if the first is let go of in silence, or the second said not to have
         * been removed.
         */
        @Test(arguments: [false, true]) func aRemovalThatLandedIsSaidByWhoeverManagesNoMore(again: Bool) async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let server = m.server
            Self.answers(m, Array(repeating: Self.noAnswer, count: 3))
            #expect(Self.isPending(try await Self.remove(m)))
            try await Self.landsUnread(m)
            #expect(try Self.intents(m).first?.landed == true)
            if again { try server.creatorEdits(Self.grace(m)) { $0.status = .active; $0.roles = [] } }
            try server.creatorSetsRoles([m.me.lowercased(): []])
            let next = try await m.family.phone(server, records: m.phone.records, guards: m.phone.guards)
            defer { next.done() }
            _ = try await Self.view(m, on: next)
            try await next.sync.letGoOfRemovals(m.summary)
            let said = try await next.sync.keptEnds().compactMap(\.cleared)
            #expect(said == (again ? [] : ["Grace is no longer in \(m.summary.name)."]), "\(said)")
            #expect(try Self.intents(m).isEmpty)
        }

        /*
         * Ada's removal goes on by itself, and Grace started her account over; so too where Ben left and has to be marked first.
         * It ends, and says what to do about it. Fails if it says to remove Ada again, which can't help.
         */
        @Test(arguments: [false, true]) func aRemovalStoppedBySomeonesNewAccountSaysWhatToDo(leaving: Bool) async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let (server, ada) = (m.server, try await Self.letAdaIn(m))
            let entry = try #require(try await Self.view(m).members.first { $0.userId.lowercased() == ada })
            server.lock.withLock { server.manage.previewAnswer = (503, ["message": "No."]) }
            #expect(Self.isPending(try await FamilyManageTests.quickly { try await m.phone.sync.removeMember(m.summary, entry, first: "Ada") { _ in } }))
            let sam = m.family.creator.userId.lowercased()
            _ = try server.replaceKeys(of: FamilyManageTests.graceEmail)
            server.lock.withLock {
                server.manage.previewAnswer = nil
                (server.manage.links, server.manage.rosterCalls) = ([:], [])
                if leaving { (server.departed, server.dueMarkLeft) = ([sam], [sam]) }
            }
            let next = try await Self.relaunched(m)
            defer { next.phone.done() }
            #expect(next.said == ["Ada wasn’t removed from \(m.summary.name). Grace’s account changed. Press Continue first, then try again."], "\(next.said)")
            #expect(try Self.intents(m).isEmpty)
            #expect(server.lock.withLock { server.manage.rosterCalls }.isEmpty && Self.raw(m).isEmpty)
        }

        /*
         * Ada left, and Grace's keys change while Ada is being marked left before Grace is removed, with a link and without
         * one: both go on one list, also where the server names her among the changed no more. Fails if the later look takes
         * Grace's keys in, gives them the folder's new key, or stops the removal over them.
         */
        @Test(arguments: [true, false]) func keysChangedAsTheDepartedAreMarkedChangeNothing(linked: Bool) async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let ada = try await Self.letAdaIn(m)
            let entry = try await Self.entry(m)
            let (server, once) = (m.server, Once())
            server.lock.withLock {
                server.manage.rosterCalls = []
                server.departed = [ada]
                server.dueMarkLeft = [ada]
                server.manage.beforeAnswer = { method, path in
                    guard method == "GET", path.hasSuffix("/identities"), once.first() else { return }
                    _ = try? server.replaceKeys(of: FamilyManageTests.graceEmail)
                    if !linked { server.lock.withLock { server.manage.links = [:]; server.dueFoldIn = [] } }
                }
            }
            let end = try await Self.remove(m, as: entry)
            #expect(end == .removed, "\(end)")
            #expect(server.lock.withLock { server.manage.rosterCalls }.isEmpty && Self.raw(m).count == 1)
            let grants = try #require(try Self.sent(m).first?["grants"] as? [[String: Any]])
            #expect(!grants.contains { ($0["granteeUserId"] as? String)?.lowercased() == Self.grace(m) })
            #expect(try await Self.stillIn(m, [Self.grace(m), ada]).isEmpty)
        }

        /*
         * Ada is removed while Grace has new keys, and what the server says of Grace is missing something: her signature over
         * them, or all of it. That's no answer, so the removal waits, and lands once it is there. Fails if the call goes out
         * without her, or the removal is given up.
         */
        @Test(arguments: [true, false]) func anAnswerMissingSomethingKeepsTheRemoval(row: Bool) async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let ada = try await Self.letAdaIn(m)
            let entry = try #require(try await Self.view(m).members.first { $0.userId.lowercased() == ada })
            let grace = try m.server.replaceKeys(of: FamilyManageTests.graceEmail)
            let id = Self.grace(m)
            m.server.lock.withLock {
                m.server.memberRow = { served in
                    guard (served["userId"] as? String)?.lowercased() == id else { return }
                    guard !row, var keys = served["identity"] as? [String: Any] else { return served["identity"] = nil }
                    keys["keysSignature"] = nil
                    served["identity"] = keys
                }
            }
            #expect(Self.isPending(try await FamilyManageTests.quickly { try await m.phone.sync.removeMember(m.summary, entry, first: "Ada") { _ in } }))
            #expect(Self.raw(m).isEmpty)
            m.server.lock.withLock { m.server.memberRow = nil }
            _ = try await Self.relaunched(m)
            #expect(try await Self.stillIn(m, [ada]).isEmpty)
            let now = try #require(try m.server.lock.withLock { try m.server.creatorChain() }.roster().members.first { $0.userId.lowercased() == id })
            #expect(now.signingPublicKey == grace.keys.signingPublicKey)
        }

        /*
         * This account's keys were replaced elsewhere, and once more between what the server says of the members and of the
         * account: the removal waits, and lands on the next look. Fails if one call is made from two answers that differ,
         * which the core refuses for good.
         */
        @Test func twoAnswersThatDifferAreNoAnswer() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let entry = try await Self.entry(m)
            let server = m.server
            _ = try server.replaceOwnKeys()
            server.lock.withLock { server.beforeIdentity = { _ = try? server.replaceOwnKeys() } }
            let end = try await Self.remove(m, as: entry)
            #expect(Self.isPending(end), "\(end)")
            #expect(Self.raw(m).isEmpty && server.lock.withLock { server.beforeIdentity == nil })
            #expect(try await Self.remove(m, as: entry) == .removed)
        }

        /*
         * This account's keys were replaced elsewhere, and the server is too busy to say which it has, or which it had, as
         * Grace is removed: the removal waits, and lands once it answers. Fails if a busy moment gives up a removal somebody
         * confirmed.
         */
        @Test(arguments: [true, false]) func aBusyMomentAboutOnesOwnKeysKeepsTheRemoval(now: Bool) async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let entry = try await Self.entry(m)
            _ = try m.server.replaceOwnKeys()
            for status in [408, 429, 503] {
                m.server.lock.withLock { if now { m.server.identityAnswer = (status, ["message": "No."]) } else { m.server.historyAnswer = (status, ["message": "No."]) } }
                let end = try await Self.remove(m, as: entry)
                #expect(Self.isPending(end), "\(status): \(end)")
            }
            #expect(Self.raw(m).isEmpty)
            m.server.lock.withLock {
                m.server.identityAnswer = nil
                m.server.historyAnswer = nil
            }
            #expect(try await Self.remove(m, as: entry) == .removed)
        }

        /* The same with a session that ended. Fails if that reads as a busy moment, and nobody is asked to sign in. */
        @Test(arguments: [true, false]) func aSessionThatEndedIsNoBusyMoment(now: Bool) async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let entry = try await Self.entry(m)
            _ = try m.server.replaceOwnKeys()
            m.server.lock.withLock { if now { m.server.identityAnswer = (401, [:]) } else { m.server.historyAnswer = (401, [:]) } }
            await #expect(throws: (any Error).self) { try await Self.remove(m, as: entry) }
            #expect(Self.raw(m).isEmpty)
        }

        /*
         * Ada left, and who left isn't answered as Grace is removed: nothing is sent and the removal waits, then both go.
         * Fails if no answer passes for nobody having left.
         */
        @Test func noAnswerAboutWhoLeftKeepsTheRemoval() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let ada = try await Self.letAdaIn(m)
            let server = m.server
            server.lock.withLock {
                server.departed = [ada]
                server.dueMarkLeft = [ada]
                // From the first pause to the second.
                server.beforeDetail = { _ in server.lock.withLock { server.detailFails = server.manage.paused.count == 1 } }
            }
            #expect(Self.isPending(try await Self.remove(m)))
            #expect(Self.raw(m).isEmpty)
            #expect(try Self.intents(m).count == 1)
            server.lock.withLock { server.beforeDetail = nil; server.detailFails = false }
            _ = try await Self.relaunched(m)
            #expect(try await Self.stillIn(m, [Self.grace(m), ada]).isEmpty)
        }

        /*
         * Grace manages the family, paused Maya and started her account over, and Ada left: taking managing from Grace can't
         * land while Ada's leaving waits, so it isn't offered. Fails if a step is offered that leads back to itself.
         */
        @Test func nothingIsOfferedThatCannotLandWhilePaused() async throws {
            let m = try await Self.family(managing: true)
            defer { m.phone.done() }
            let ada = try await Self.letAdaIn(m)
            _ = try m.server.replaceKeys(of: FamilyManageTests.graceEmail)
            let (me, grace) = (m.me.lowercased(), Self.grace(m))
            m.server.lock.withLock {
                m.server.manage.links = [:]
                m.server.departed = [ada]
                m.server.dueMarkLeft = [ada]
                m.server.manage.pauseAnswer = (409, ["code": "held", "message": "Your changes are paused."])
                m.server.manage.holds = [["userId": me, "heldBy": grace]]
            }
            #expect(try await Self.remove(m) == .held(by: grace, targetManages: false))
        }

        /*
         * Stopped while someone else's leaving is finished: the next process finishes it, then removes Grace. Fails if her
         * removal lives only in the process that began it.
         */
        @Test func aRemovalStoppedByALeavingGoesOnAfterARelaunch() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let ada = try await Self.letAdaIn(m)
            m.server.lock.withLock {
                m.server.departed = [ada]
                m.server.dueMarkLeft = [ada]
                m.server.manage.rosterAnswers = Array(repeating: { (503, ["message": "HushOS is temporarily unavailable."]) }, count: 3)
            }
            #expect(Self.isPending(try await Self.remove(m)))
            #expect(Self.raw(m).isEmpty)
            let next = try await Self.relaunched(m)
            defer { next.phone.done() }
            #expect(next.said == ["Grace is no longer in Lindqvist family."])
            #expect(try await Self.stillIn(m, [Self.grace(m), ada], on: next.phone).isEmpty)
        }

        /*
         * The kept call sent again meets "someone left", a busy plan, another manager's change or a server that wants a newer
         * HushOS: that ends the call, never the removal, which is made again. Fails if a "not yet" ends what the person confirmed, or she is said to be still there and then gone.
         */
        @Test(arguments: ["left-due", "busy", "unsupported", "stale", "members-changed"]) func aNotYetToTheKeptCallDoesNotEndTheRemoval(code: String) async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            Self.answers(m, Array(repeating: Self.noAnswer, count: 3) + [answering(409, ["code": code, "message": "Try again in a moment."])])
            #expect(Self.isPending(try await Self.remove(m)))
            let next = try await Self.relaunched(m)
            defer { next.phone.done() }
            #expect(next.said == ["Grace is no longer in Lindqvist family."])
            #expect(try await next.phone.sync.keptEnds().count == 1)
            #expect(Set(Self.raw(m)).count == 2)
            #expect(try await !Self.isIn(m, on: next.phone))
        }

        /*
         * Going on by itself, it meets something that isn't the server's no to it, at its first question or at its call: a wanted
         * update, an answer with nothing definite in it, a folder or somebody else's change to finish first. Nothing is said, and
         * the next opening removes her; so it does where that met her manager's press. Fails if she stays with nobody told.
         */
        @Test(arguments: [(426, "unsupported"), (404, nil), (409, "rotating"), (409, "succession-due")] as [(Int, String?)], [true, false])
        func aRemovalGoingOnWaitsForWhateverIsNotANo(answer: (status: Int, code: String?), atItsCall: Bool) async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            var body = ["message": "Something else first."]
            body["code"] = answer.code
            if !(answer.status == 426 && !atItsCall) {
                m.server.lock.withLock { m.server.manage.previewAnswer = (503, ["message": "HushOS is temporarily unavailable."]) }
                #expect(Self.isPending(try await Self.remove(m)))
            }
            m.server.lock.withLock { m.server.manage.previewAnswer = atItsCall ? nil : (answer.status, body) }
            if atItsCall { Self.answers(m, Array(repeating: answering(answer.status, body), count: 4)) }
            if !(answer.status == 426 && !atItsCall) {
                let looked = try await Self.relaunched(m)
                looked.phone.done()
                #expect(looked.said.isEmpty, "\(looked.said)")
            } else {
                #expect(Self.isPending(try await Self.remove(m)), "pressed")
            }
            #expect(try Self.intents(m).count == 1)
            m.server.lock.withLock { m.server.manage.previewAnswer = nil }
            Self.answers(m, [])
            let next = try await Self.relaunched(m)
            defer { next.phone.done() }
            #expect(next.said == ["Grace is no longer in \(m.summary.name)."])
            #expect(try await !Self.isIn(m, on: next.phone))
        }

        /*
         * The same at its pause, where the server also answers that the member list moved while she is in it as confirmed. Fails if
         * the removal ends there.
         */
        @Test(arguments: [(404, nil), (409, "rotating"), (409, "members-changed")] as [(Int, String?)])
        func aPauseThatIsNotANoLeavesTheRemoval(answer: (status: Int, code: String?)) async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            var body = ["message": "Something else first."]
            body["code"] = answer.code
            m.server.lock.withLock { m.server.manage.previewAnswer = (503, ["message": "HushOS is temporarily unavailable."]) }
            #expect(Self.isPending(try await Self.remove(m)))
            m.server.lock.withLock { (m.server.manage.previewAnswer, m.server.manage.pauseAnswer) = (nil, (answer.status, body)) }
            let looked = try await Self.relaunched(m)
            looked.phone.done()
            #expect(looked.said.isEmpty, "\(looked.said)")
            #expect(try Self.intents(m).count == 1)
            m.server.lock.withLock { m.server.manage.pauseAnswer = nil }
            let next = try await Self.relaunched(m)
            defer { next.phone.done() }
            #expect(next.said == ["Grace is no longer in \(m.summary.name)."])
        }

        /*
         * This phone refuses to sign it (the server drew an epoch the folder is past), which is no answer about her: nothing is
         * said, and the next opening removes her. Fails if the removal ends there.
         */
        @Test func whatThisPhoneWontSignIsNoAnswer() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            m.server.lock.withLock { m.server.manage.previewAnswer = (503, ["message": "HushOS is temporarily unavailable."]) }
            #expect(Self.isPending(try await Self.remove(m)))
            m.server.lock.withLock { m.server.manage.previewAnswer = nil }
            try m.server.replaceKeys(target: 100)
            let looked = try await Self.relaunched(m)
            looked.phone.done()
            #expect(looked.said.isEmpty && Self.raw(m).isEmpty, "\(looked.said)")
            #expect(try Self.intents(m).count == 1)
            m.server.epochsPast(100)
            let next = try await Self.relaunched(m)
            defer { next.phone.done() }
            #expect(next.said == ["Grace is no longer in \(m.summary.name)."])
        }

        /*
         * She pays for a plan, and the server says what to do about it: at the first question, at the call, or to the kept call.
         * Fails if the manager is only told to remove her again.
         */
        @Test(arguments: ["first question", "call", "kept call"]) func aPayersReasonIsSaidWithHerName(at place: String) async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let words = "They paid for the family’s Plus plan this period. Contact support."
            let no: (Int, [String: Any]) = (409, ["code": "payer", "message": words])
            if place == "kept call" {
                Self.answers(m, Array(repeating: Self.noAnswer, count: 3) + [answering(no.0, no.1)])
            } else {
                m.server.lock.withLock { m.server.manage.previewAnswer = (503, ["message": "HushOS is temporarily unavailable."]) }
            }
            #expect(Self.isPending(try await Self.remove(m)))
            m.server.lock.withLock { m.server.manage.previewAnswer = place == "first question" ? no : nil }
            if place == "call" { Self.answers(m, [answering(no.0, no.1)]) }
            let next = try await Self.relaunched(m)
            defer { next.phone.done() }
            #expect(next.said == ["Grace wasn’t removed from \(m.summary.name). \(words)"])
        }

        /*
         * A folder's key change has to end before her removal, and only a newer HushOS finishes it: pressed or going on by itself,
         * the removal waits with nothing said, and once the key change can end she is removed. Fails if it is let go of there.
         */
        @Test(arguments: [true, false]) func aRemovalWaitsForAKeyChangeOnlyAnUpdateFinishes(pressed: Bool) async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            try m.server.replaceKeys(target: 100)
            m.server.epochsPast(100)
            m.server.lock.withLock {
                m.server.rotations.untaken = [m.family.fileId]
                m.server.manage.previewAnswer = pressed ? nil : (503, ["message": "HushOS is temporarily unavailable."])
            }
            #expect(Self.isPending(try await Self.remove(m)))
            m.server.lock.withLock { m.server.manage.previewAnswer = nil }
            if !pressed {
                let looked = try await Self.relaunched(m)
                looked.phone.done()
                #expect(looked.said.isEmpty, "\(looked.said)")
            }
            #expect(try Self.intents(m).count == 1)
            #expect(m.server.running(m.family.rootId) && Self.raw(m).isEmpty)
            m.server.lock.withLock { m.server.rotations.untaken = [] }
            let next = try await Self.relaunched(m)
            defer { next.phone.done() }
            #expect(next.said == ["Grace is no longer in \(m.summary.name)."])
            #expect(try await !Self.isIn(m, on: next.phone))
        }

        /*
         * The server's no does end one that goes on by itself, wherever it says it, and what is said then names her: no sheet is
         * open that does. Fails if only the family, or a rule, is named, or the removal is tried for ever.
         */
        @Test(arguments: ["first question", "pause", "call", "kept call"]) func aNoEndsARemovalGoingOnAndNamesThem(at place: String) async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let no: (Int, [String: Any]) = (409, ["code": "invalid", "message": "Couldn’t save that change."])
            if place == "kept call" {
                Self.answers(m, Array(repeating: Self.noAnswer, count: 3) + [answering(403, ["code": "forbidden", "message": "Managers only."])])
            } else {
                m.server.lock.withLock { m.server.manage.previewAnswer = (503, ["message": "HushOS is temporarily unavailable."]) }
            }
            #expect(Self.isPending(try await Self.remove(m)))
            m.server.lock.withLock {
                m.server.manage.previewAnswer = place == "first question" ? no : nil
                if place == "pause" { m.server.manage.pauseAnswer = no }
            }
            if place == "call" { Self.answers(m, [answering(no.0, no.1)]) }
            let next = try await Self.relaunched(m)
            defer { next.phone.done() }
            #expect(next.said == ["Grace wasn’t removed from \(m.summary.name)." + (place == "kept call" ? "" : " Remove them again if you still want to.")])
            #expect(try Self.intents(m).isEmpty)
            #expect(try await Self.isIn(m, on: next.phone))
        }

        /*
         * Kept with nothing signed, and nobody opened the family for three days: let go of at the next opening and said once.
         * Until then it goes on, and a signed one without an answer is asked about however old it is. Fails if someone is
         * removed weeks after the press, or a signed removal is given up on.
         */
        @Test(arguments: [(0, false, true), (2, false, true), (4, false, false), (30, true, true)])
        func aKeptRemovalGoesOnForThreeDays(days: Double, signed: Bool, made: Bool) async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            if signed {
                Self.answers(m, Array(repeating: Self.noAnswer, count: 3))
            } else {
                m.server.lock.withLock { m.server.manage.previewAnswer = (503, ["message": "HushOS is temporarily unavailable."]) }
            }
            #expect(Self.isPending(try await Self.remove(m)))
            m.server.lock.withLock { m.server.manage.previewAnswer = nil }
            let later = Date().addingTimeInterval(days * 24 * 60 * 60 + 60)
            let next = try await FamilySync.$clock.withValue({ later }) { try await Self.relaunched(m) }
            defer { next.phone.done() }
            let family = m.summary.name
            #expect(next.said == [made ? "Grace is no longer in \(family)." : "Grace wasn’t removed from \(family). Remove them again if you still want to."])
            #expect(try await Self.isIn(m, on: next.phone) == !made)
            #expect(try Self.intents(m).isEmpty)
        }

        /*
         * One kept without a time, by a build from before: its three days count from the first look, and stopping again doesn't
         * start them anew. Fails if it is let go of unseen, or goes on for ever.
         */
        @Test func aRemovalKeptWithoutATimeCountsFromTheFirstLook() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let unavailable: (Int, [String: Any]) = (503, ["message": "HushOS is temporarily unavailable."])
            m.server.lock.withLock { m.server.manage.previewAnswer = unavailable }
            #expect(Self.isPending(try await Self.remove(m)))
            var old = try #require(try Self.intents(m).first)
            old.at = nil
            try m.phone.records.keepRemoval(userId: m.me, groupId: m.family.groupId, old)
            let start = Date()
            for (day, kept) in [(10.0, true), (12.0, true), (14.0, false)] {
                let at = start.addingTimeInterval(day * 24 * 60 * 60)
                let next = try await FamilySync.$clock.withValue({ at }) { try await Self.relaunched(m) }
                next.phone.done()
                #expect(try Self.intents(m).isEmpty == !kept)
                #expect(next.said.count == (kept ? 0 : 1))
            }
            #expect(Self.raw(m).isEmpty)
        }

        /*
         * Whoever confirmed it stops managing the family: let go of on the family's page and said once. Fails if it waits unseen, to
         * remove her when they manage it again.
         */
        @Test func aRemovalOfSomeoneWhoManagesNoMoreIsLetGoOf() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            m.server.lock.withLock { m.server.manage.previewAnswer = (503, ["message": "HushOS is temporarily unavailable."]) }
            #expect(Self.isPending(try await Self.remove(m)))
            m.server.lock.withLock { m.server.manage.previewAnswer = nil }
            // Still managing it: the page's look changes nothing.
            try await m.phone.sync.letGoOfRemovals(m.summary)
            #expect(try Self.intents(m).count == 1)
            try m.server.creatorSetsRoles([m.me.lowercased(): []])
            try await m.phone.sync.letGoOfRemovals(m.summary)
            #expect(try await m.phone.sync.keptEnds().compactMap(\.cleared) == ["Grace wasn’t removed from \(m.summary.name)."])
            #expect(try Self.intents(m).isEmpty && Self.raw(m).isEmpty)
            #expect(try await Self.isIn(m, on: m.phone))
            // Said once: the next look finds nothing kept.
            try await m.phone.sync.letGoOfRemovals(m.summary)
            #expect(try await m.phone.sync.keptEnds().count == 1)
        }

        /*
         * The same, with the removal signed and no answer to it: it may have landed, so it stays to be asked about. Fails if it is
         * said not to have happened.
         */
        @Test func aSignedRemovalOutlastsManaging() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            Self.answers(m, Array(repeating: Self.noAnswer, count: 3))
            #expect(Self.isPending(try await Self.remove(m)))
            try m.server.creatorSetsRoles([m.me.lowercased(): []])
            try await m.phone.sync.letGoOfRemovals(m.summary)
            #expect(try await m.phone.sync.keptEnds().isEmpty)
            #expect(try m.kept.count == 1 && Self.intents(m).count == 1)
        }

        /*
         * The removal landed with every answer lost, and Sam let her in again since. The kept call is known as landed and takes
         * the removal with it, and nothing is said, also where the family can't be read right after (`read`), for however long.
         * Fails if it goes on: she is removed from a membership nobody asked to end, or the manager is told to try again.
         */
        @Test(arguments: [true, false]) func aRemovalThatLandedUnheardIsNeverMadeAgain(read: Bool) async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let server = m.server
            let lands: @Sendable ([String: Any]) -> (Int, Any)? = { body in
                server.lock.withLock { _ = server.apply(body, userId: "") }
                return (503, ["message": "HushOS is temporarily unavailable."])
            }
            Self.answers(m, [lands, Self.noAnswer, Self.noAnswer])
            #expect(Self.isPending(try await Self.remove(m)))
            #expect(try Self.intents(m).count == 1)
            try server.creatorEdits(Self.grace(m)) { $0.status = .active; $0.roles = [] }
            let before = Self.raw(m).count
            if !read {
                let unread = try await m.family.phone(server, records: m.phone.records, guards: m.phone.guards)
                _ = try await Self.view(m, on: unread)
                server.lock.withLock { server.rostersFail = true }
                _ = try? await FamilyManageTests.quickly { try await unread.sync.resumeOutbox(m.family.groupId, names: [:]) }
                unread.done()
                server.lock.withLock { server.rostersFail = false }
                #expect(try m.kept.isEmpty && Self.intents(m).count == 1)
            }
            let later = Date().addingTimeInterval(read ? 0 : 4 * 24 * 60 * 60)
            let next = try await FamilySync.$clock.withValue({ later }) { try await Self.relaunched(m) }
            defer { next.phone.done() }
            #expect(Set(Self.raw(m)).count == 1 && Self.raw(m).count <= before + 1, "a second removal was signed")
            #expect(next.said.isEmpty, "\(next.said)")
            #expect(try await Self.isIn(m, on: next.phone))
            #expect(try m.kept.isEmpty && Self.intents(m).isEmpty)
        }

        /*
         * Her entry changed since it was confirmed: before a removal goes on at the next open, or after its last look, as the call
         * is signed. Nothing is signed, and she is never said to be gone. Fails if a removal takes whatever membership she has by
         * then.
         */
        @Test(arguments: [true, false]) func aRemovalNeverActsOnAMembershipNobodyConfirmed(relaunch: Bool) async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let (server, grace) = (m.server, Self.grace(m))
            let entry = try await Self.entry(m)
            if relaunch {
                server.lock.withLock { server.rostersFail = true }
                #expect(Self.isPending(try await Self.remove(m, as: entry)))
                server.lock.withLock { server.rostersFail = false }
                try server.creatorSetsRoles([grace: [.billing]])
                let next = try await Self.relaunched(m)
                defer { next.phone.done() }
                #expect(next.said == ["Grace wasn’t removed from Lindqvist family. Remove them again if you still want to."])
                #expect(Self.paused(m).isEmpty)
                #expect(try await Self.isIn(m, on: next.phone))
            } else {
                let signing = Once()
                server.onRosters = {
                    guard server.lock.withLock({ server.manage.paused.count }) == 2, signing.first() else { return }
                    try? server.creatorSetsRoles([grace: [.billing]])
                }
                #expect(try await Self.remove(m, as: entry) == .moved)
                #expect(!signing.first(), "nothing changed")
                #expect(try await Self.isIn(m))
            }
            #expect(Self.raw(m).isEmpty)
            #expect(try Self.intents(m).isEmpty)
        }

        /*
         * Taking managing from her landed and nobody heard: in the next process her entry as that left it is still the one
         * confirmed, and she is removed. What it leaves, and the call, are on disk with the removal before the call is sent.
         * Fails if the removal is given up as changed, or an app stopped as it is sent would give it up.
         */
        @Test func aRemovalWhoseFirstStepLandedUnheardGoesOn() async throws {
            let m = try await Self.family(managing: true)
            defer { m.phone.done() }
            let (server, grace) = (m.server, Self.grace(m))
            let (unnoted, records, me, groupId) = (Once(), m.phone.records, m.me, m.family.groupId)
            let lands: @Sendable ([String: Any]) -> (Int, Any)? = { body in
                let (noted, call) = ((try? records.removals(userId: me, groupId: groupId))?.first, (try? records.outboxList(userId: me, groupId: groupId))?.first)
                if noted?.demoted == nil || noted?.outboxId != call?.outboxId.lowercased() { _ = unnoted.first() }
                server.lock.withLock { _ = server.apply(body, userId: grace) }
                return (503, ["message": "HushOS is temporarily unavailable."])
            }
            server.lock.withLock { server.manage.memberAnswers = [lands, Self.noAnswer, Self.noAnswer] }
            #expect(Self.isPending(try await Self.remove(m, demote: true)))
            #expect(unnoted.first(), "sent before the removal knew it")
            #expect(Self.raw(m).isEmpty)
            let next = try await Self.relaunched(m)
            defer { next.phone.done() }
            #expect(next.said.last == "Grace is no longer in Lindqvist family.")
            #expect(try await !Self.isIn(m, on: next.phone))
        }

        /*
         * The same step got no answer, and Sam named her changed keys meanwhile at the very version it would have taken, without
         * managing either. The removal is held to her keys too: nothing is signed. Fails if a version and roles alone match.
         */
        @Test func aMembershipUnderOtherKeysIsNotTheOneConfirmed() async throws {
            let m = try await Self.family(managing: true)
            defer { m.phone.done() }
            let (server, grace) = (m.server, Self.grace(m))
            server.lock.withLock { server.manage.memberAnswers = Array(repeating: Self.noAnswer, count: 3) }
            #expect(Self.isPending(try await Self.remove(m, demote: true)))
            let demoted = try #require(try Self.intents(m).first?.demoted)
            let other = try await onLargeStack { try FamilyPerson(userId: grace, keyVersion: 2) }
            server.lock.withLock { server.manage.people[FamilyManageTests.graceEmail] = (other, "Grace Holm") }
            try server.creatorEdits(grace) { $0 = try other.entry([], since: $0.sinceVersion) }
            let next = try await Self.relaunched(m)
            defer { next.phone.done() }
            let now = try await Self.entry(m, on: next.phone)
            #expect(now.since == demoted.since && now.roles == demoted.roles, "not at the version the step would have taken")
            #expect(next.said.contains("Grace wasn’t removed from Lindqvist family. Remove them again if you still want to."))
            #expect(Self.raw(m).isEmpty)
            #expect(try Self.intents(m).isEmpty)
        }

        /*
         * Taking managing from her keeps meeting another manager's change, three times: nothing definite was said, so the removal
         * stays and goes on at the next open. Fails if a step that may pass next time ends it as refused.
         */
        @Test func aFirstStepThatKeepsChangingKeepsTheRemoval() async throws {
            let m = try await Self.family(managing: true)
            defer { m.phone.done() }
            let server = m.server
            let beaten: @Sendable ([String: Any]) -> (Int, Any)? = { _ in
                try? server.creatorChangesTheList()
                return (409, ["code": "stale", "message": "Another change to the family landed first."])
            }
            server.lock.withLock { server.manage.memberAnswers = [beaten, beaten, beaten] }
            #expect(Self.isPending(try await Self.remove(m, demote: true)))
            #expect(try Self.intents(m).count == 1)
            let next = try await Self.relaunched(m)
            defer { next.phone.done() }
            #expect(next.said == ["Grace is no longer in Lindqvist family."])
            #expect(try await !Self.isIn(m, on: next.phone))
        }

        /*
         * The server says the member list moved: she is said to be gone only once she is. Fails if someone still in the family is
         * reported as no longer in it.
         */
        @Test func goneIsSaidOnlyOfSomeoneWhoIs() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let entry = try await Self.entry(m)
            m.server.lock.withLock { m.server.manage.pauseAnswer = (409, ["code": "members-changed", "message": "They aren’t in this family any more."]) }
            #expect(try await Self.remove(m) == .moved)
            m.server.lock.withLock { m.server.manage.pauseAnswer = nil }
            #expect(try await Self.remove(m) == .removed)
            #expect(try await Self.remove(m, as: entry) == .changed)
            #expect(try Self.intents(m).isEmpty)
        }

        /*
         * The kept call can't be opened any more: it is said as lost, to be made again, and the removal goes with it. Fails if a
         * fresh removal is signed behind that word.
         */
        @Test func aRemovalLostUnopenedIsNotMadeAgainUnasked() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            Self.answers(m, Array(repeating: Self.noAnswer, count: 3))
            #expect(Self.isPending(try await Self.remove(m)))
            let kept = try #require(try m.kept.first)
            #expect(try Self.intents(m).first?.outboxId == kept.outboxId.lowercased())
            try m.phone.records.outboxPut(userId: m.me, groupId: m.family.groupId, outboxId: kept.outboxId, KeptCall(entry: "AAAA"))
            let before = Self.raw(m).count
            let next = try await Self.relaunched(m)
            defer { next.phone.done() }
            guard case .refused(let words)? = next.ends.values.first else { Issue.record("not said as lost"); return }
            #expect(words.contains("Make it again") && next.ends.count == 1)
            #expect(Self.raw(m).count == before)
            #expect(try await Self.isIn(m, on: next.phone))
            #expect(try Self.intents(m).isEmpty)
        }

        /*
         * Another change landed first, and the read before it is made again gets no answer: the removal is still kept, though its
         * call is gone. Fails if the end of a call takes the removal the person was told goes on.
         */
        @Test func anOvertakenRemovalWithNoAnswerAfterItIsStillKept() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let server = m.server
            Self.answers(m, [{ _ in
                try? server.creatorChangesTheList()
                server.lock.withLock { server.rostersFail = true }
                return (409, ["code": "stale", "message": "Another change to the family landed first."])
            }])
            #expect(Self.isPending(try await Self.remove(m)))
            #expect(try m.kept.isEmpty)
            #expect(try Self.intents(m).count == 1)
            server.lock.withLock { server.rostersFail = false }
            let next = try await Self.relaunched(m)
            defer { next.phone.done() }
            #expect(next.said == ["Grace is no longer in Lindqvist family."])
            #expect(try await !Self.isIn(m, on: next.phone))
        }

        /*
         * The server said no, or the family kept changing under it, and no call is left unresolved: the sheet says it failed, and
         * the next opening removes nobody. Fails if someone is removed later with nobody pressing again.
         */
        @Test(arguments: ["refused", "signed out", "kept changing"]) func aFailedRemovalNeverGoesOnByItself(how: String) async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let server = m.server
            let said: RemovalEnd
            switch how {
            case "kept changing":
                Self.answers(m, Array(repeating: Self.stale(server), count: FamilySync.removalRounds))
                said = try await Self.remove(m)
                #expect(said == .failed("Lindqvist family kept changing. Try again in a moment."))
            case "refused":
                server.lock.withLock { server.manage.previewAnswer = (403, ["code": "forbidden", "message": "Only a manager can do that."]) }
                said = try await Self.remove(m)
            default:
                server.lock.withLock { server.manage.previewAnswer = (401, ["message": "Sign in again."]) }
                do {
                    said = try await Self.remove(m)
                    Issue.record("a lost session wasn't thrown on")
                } catch {
                    #expect(endsSession(error))
                    said = await m.phone.sync.removalStopped(m.family.groupId, userId: Self.grace(m), family: "Lindqvist family", error)
                }
            }
            guard case .failed = said else { Issue.record("\(said)"); return }
            #expect(try m.kept.isEmpty && Self.intents(m).isEmpty)
            server.lock.withLock { server.manage.previewAnswer = nil }
            // Signed in as it was again.
            SessionVerdicts.lift(SessionVerdicts.suspensions(m.phone.vault.api.session), m.phone.vault.api.session)
            let before = Self.raw(m).count
            let next = try await Self.relaunched(m)
            defer { next.phone.done() }
            #expect(next.said.isEmpty && Self.raw(m).count == before)
            #expect(try await Self.isIn(m, on: next.phone))
        }

        /*
         * The server refuses, and what was kept of the removal can't be read then, so it can't be let go of either: the sheet says
         * it goes on, and it does at the next opening. Fails if a record nobody could read is taken for none, and she is removed
         * behind a "Try again".
         */
        @Test func aRecordThatCantBeReadIsNeverSaidToBeGone() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let server = m.server
            let file = m.phone.records.folder.appendingPathComponent("outbox/\(m.me.lowercased())_\(m.family.groupId).removals")
            let kept = Kept()
            server.lock.withLock {
                server.manage.previewAnswer = (403, ["code": "forbidden", "message": "Only a manager can do that."])
                server.manage.beforeAnswer = { _, path in
                    guard path.hasSuffix("/remove-preview") else { return }
                    kept.take(from: file)
                    try? Data("not a record".utf8).write(to: file)
                }
            }
            do {
                Issue.record("\(try await Self.remove(m))")
            } catch {
                #expect(await m.phone.sync.removalStopped(m.family.groupId, userId: Self.grace(m), family: "Lindqvist family", error) == .pending(Self.later))
            }
            server.lock.withLock { server.manage.previewAnswer = nil; server.manage.beforeAnswer = nil }
            // Readable again, with what it held.
            try #require(kept.data).write(to: file)
            let next = try await Self.relaunched(m)
            defer { next.phone.done() }
            #expect(next.said == ["Grace is no longer in Lindqvist family."])
        }

        /*
         * Pressed again while the first call is unresolved, and the session is refused: that call may have landed and is sent
         * again, so the sheet says it goes on. Fails if it reads as a failure while the removal is still on its way.
         */
        @Test func aCallLeftUnresolvedIsNeverSaidToHaveFailed() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let entry = try await Self.entry(m)
            Self.answers(m, Array(repeating: Self.noAnswer, count: 3))
            #expect(Self.isPending(try await Self.remove(m, as: entry)))
            Self.answers(m, [answering(401, ["message": "Sign in again."])])
            do {
                _ = try await Self.remove(m, as: entry)
                Issue.record("a lost session wasn't thrown on")
            } catch {
                #expect(endsSession(error))
                #expect(await m.phone.sync.removalStopped(m.family.groupId, userId: Self.grace(m), family: "Lindqvist family", error) == .pending(Self.later))
            }
            #expect(try m.kept.count == 1 && Self.intents(m).count == 1)
        }

        /*
         * Another change landed first and the removal is made again: it is on disk at every request until then. Fails if an app
         * stopped in between forgets what was confirmed.
         */
        @Test func anOvertakenRemovalStaysOnDiskWhileItIsMadeAgain() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let (server, records, me, groupId) = (m.server, m.phone.records, m.me, m.family.groupId)
            let gone = Steps()
            Self.answers(m, [{ body in
                server.lock.withLock {
                    server.manage.beforeAnswer = { _, _ in
                        if (try? records.removals(userId: me, groupId: groupId))?.count != 1 { gone.add(.remove) }
                    }
                }
                return Self.stale(server)(body)
            }, { _ in
                server.lock.withLock { server.manage.beforeAnswer = nil }
                return nil
            }])
            #expect(try await Self.remove(m) == .removed)
            #expect(Self.raw(m).count == 2)
            #expect(gone.all.isEmpty, "not on disk while it was made again")
        }

        /*
         * Stopping her managing the family meets someone who left, and marking them gets no answer: the removal waits for that
         * and goes on. Fails if a step nobody refused ends it.
         */
        @Test func aFirstStepWaitingOnALeavingKeepsTheRemoval() async throws {
            let m = try await Self.family(managing: true)
            defer { m.phone.done() }
            let ada = try await Self.letAdaIn(m)
            let server = m.server
            server.lock.withLock {
                server.manage.memberAnswers = [{ _ in
                    server.lock.withLock { server.departed = [ada]; server.dueMarkLeft = [ada] }
                    return (409, ["code": "left-due", "message": "Someone left.", "data": ["userIds": [ada]]])
                }]
                server.manage.rosterAnswers = Array(repeating: { (503, ["message": "HushOS is temporarily unavailable."]) }, count: 3)
            }
            #expect(Self.isPending(try await Self.remove(m, demote: true)))
            #expect(try Self.intents(m).count == 1)
            let next = try await Self.relaunched(m)
            defer { next.phone.done() }
            #expect(next.said == ["Grace is no longer in Lindqvist family."])
            #expect(try await Self.stillIn(m, [Self.grace(m), ada], on: next.phone).isEmpty)
        }

        /*
         * The removal landed unheard, Sam let her in again, and the manager presses once more. On the page from before, she is
         * never said to be gone, nor removed again; pressed on her entry as it is now, she is. Fails if an old landing speaks
         * for today, or a press on what the page shows does nothing.
         */
        @Test(arguments: [true, false]) func anOldLandingNeverSpeaksForToday(before: Bool) async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let server = m.server
            let entry = try await Self.entry(m)
            let lands: @Sendable ([String: Any]) -> (Int, Any)? = { body in
                server.lock.withLock { _ = server.apply(body, userId: "") }
                return (503, ["message": "HushOS is temporarily unavailable."])
            }
            Self.answers(m, [lands, Self.noAnswer, Self.noAnswer])
            #expect(Self.isPending(try await Self.remove(m, as: entry)))
            try server.creatorEdits(Self.grace(m)) { $0.status = .active; $0.roles = [] }
            // The phone has the member list she is back on, so the kept call is known to have landed.
            _ = try await Self.view(m)
            if before {
                #expect(try await Self.remove(m, as: entry) == .moved)
                #expect(Set(Self.raw(m)).count == 1, "a second removal was signed")
                #expect(try await Self.isIn(m))
            } else {
                #expect(try await Self.remove(m) == .removed)
                #expect(try await !Self.isIn(m))
            }
            #expect(try m.kept.isEmpty && Self.intents(m).isEmpty)
        }

        /*
         * The kept call lands at the second press, and the family can't be read after it: the sheet says it goes on, and it is on
         * disk until a read says she is out. Fails if that is said with nothing kept.
         */
        @Test func aLandingNobodyCouldReadAfterIsStillKept() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let (entry, server) = (try await Self.entry(m), m.server)
            Self.answers(m, Array(repeating: Self.noAnswer, count: 3) + [{ _ in
                server.lock.withLock { server.rostersFail = true }
                return nil
            }])
            #expect(Self.isPending(try await Self.remove(m, as: entry)))
            #expect(Self.isPending(try await Self.remove(m, as: entry)))
            #expect(try m.kept.isEmpty && Self.intents(m).count == 1)
            server.lock.withLock { server.rostersFail = false }
            let next = try await Self.relaunched(m)
            defer { next.phone.done() }
            #expect(try await !Self.isIn(m, on: next.phone))
            #expect(try Self.intents(m).isEmpty)
        }

        /*
         * A key change runs in the folder over a list of shares nobody can check here: the removal finishes it all the same,
         * ending what the list can't vouch for, and leaves the list as it is. Fails if one unreadable list keeps someone in the
         * family for good.
         */
        @Test func aRunningKeyChangeIsFinishedThoughTheListCannotBeChecked() async throws {
            let m = try await Self.family()
            defer { m.phone.done() }
            let (_, link, _, _) = try await FamilySharingTests.sharedFile(m)
            let workspace = m.family.workspaceId
            let read = try await m.phone.vault.readList(workspace)
            let seen = try await m.phone.vault.checkList(workspace, read: read)
            let rival = try await FamilySharingTests.elsewhere(m, after: nil, seen + [try FamilySharingTests.phantom(m)], version: read.version + 1)
            let served = try FamilySharingTests.workLink(m, link)
            FamilySharingTests.serveLive(m, refused: true)
            // Another manager gave the folder new keys, the list out of turn sealed again under them.
            try m.server.replaceKeys(target: 9)
            let list = read.version + 2
            let newKey = try m.server.lock.withLock {
                m.server.rotations.workLinks[m.family.fileId] = [served]
                return try #require(m.server.rotations.areaKeys[2])
            }
            m.server.storeDocument(workspace, "family-shares", version: list,
                                   envelope: try documentSeal(ctx: DocumentContext(workspaceId: workspace, kind: "family-shares", version: UInt64(list)), workspaceKey: newKey, json: rival.json))
            _ = try await Self.view(m)
            let steps = Steps()
            let end = try await Self.remove(m, steps: steps)
            #expect(end == .removed, "\(end)")
            #expect(steps.all == [.hold, .finish, .remove])
            #expect(m.server.document(workspace, "family-shares")?.version == list, "a list it can't judge was written")
            #expect(try await !Self.isIn(m))
        }
    }
}
