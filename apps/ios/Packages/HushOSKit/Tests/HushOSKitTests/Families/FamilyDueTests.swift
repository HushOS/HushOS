import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * A manager's phone finishes what someone who left leaves to do (Android's runDue, the web's removal.ts), against the stub
 * server with real member lists and the core's ledger: they are marked left, every folder gets new keys they aren't given,
 * and the family can be changed again on the same phone.
 */
extension OnFakeDrive {
    @Suite struct FamilyDueTests {
        typealias Managed = FamilyManageTests.Managed

        /* Grace was let in, then left on her own device: route 3 names her, the member list still has her active. */
        private static func left() async throws -> Managed {
            let m = try await FamilyManageTests.managed()
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.letIn(m.summary, try await m.waitingGrace()) } == .landed)
            m.server.lock.withLock {
                m.server.manage.landsKeys = true
                m.server.manage.callBodies = []
                m.server.departed = [m.grace.userId.lowercased()]
                m.server.dueMarkLeft = [m.grace.userId.lowercased()]
            }
            return m
        }

        private static func due(_ m: Managed, on phone: FamilyFixture.Phone? = nil) async throws -> FamilySync.DueDone {
            let phone = phone ?? m.phone
            return try await FamilyManageTests.quickly { try await phone.sync.runDue(m.summary) }
        }

        private static func marked(_ m: Managed) throws -> [String] {
            try m.server.lock.withLock { try m.server.creatorChain() }.roster().members.filter { $0.status == .left }.map { $0.userId.lowercased() }.sorted()
        }

        private static func length(_ m: Managed) -> Int { m.server.lock.withLock { m.server.chain.count } }

        private static func calls(_ m: Managed) throws -> [[String: Any]] {
            try m.server.callBodies.map { try #require(try JSONSerialization.jsonObject(with: $0) as? [String: Any]) }
        }

        private static func view(_ m: Managed, on phone: FamilyFixture.Phone? = nil) async throws -> FamilyView {
            guard case .accepted(let view) = await (phone ?? m.phone).sync.sync(m.summary) else { throw FamilyFailure(message: "not accepted") }
            return view
        }

        private static func script(_ m: Managed, _ answers: [@Sendable () -> (Int, Any)?]) {
            m.server.lock.withLock { m.server.manage.rosterAnswers = answers }
        }

        private static let noAnswer: @Sendable () -> (Int, Any)? = { (503, ["message": "HushOS is temporarily unavailable."]) }

        private static func person(_ m: Managed, _ email: String, _ name: String) async throws -> FamilyPerson {
            let person = try await onLargeStack { try FamilyPerson() }
            m.server.waiting(person, email: email, name: name)
            return person
        }

        /*
         * One call marks her left and gives the folder new keys, which go to everyone but her; the folder opens under them
         * here, and nothing is due or kept after. Fails if she stays on the list, is given the new key, or keeps the old one
         * in use.
         */
        @Test func someoneWhoLeftIsMarkedLeftAndEveryFolderGetsNewKeys() async throws {
            let m = try await Self.left()
            defer { m.phone.done() }
            let grace = m.grace.userId.lowercased()
            #expect(await m.phone.sync.hasDue(try await Self.view(m), try await m.phone.sync.members(m.family.groupId)))
            #expect(try await Self.due(m) == FamilySync.DueDone(changed: true))
            #expect(try Self.marked(m) == [grace])
            let calls = try Self.calls(m)
            try #require(calls.count == 1)
            #expect((calls[0]["rotations"] as? [[String: Any]])?.map { $0["workspaceId"] as? String } == [m.family.workspaceId.lowercased()])
            let given = (calls[0]["grants"] as? [[String: Any]] ?? []).compactMap { ($0["granteeUserId"] as? String)?.lowercased() }
            #expect(!given.isEmpty && !given.contains(grace), "she was given the new key")
            let view = try await Self.view(m)
            #expect(view.areas.first?.opened == true && view.areas.first?.rootListed == true)
            #expect(try m.kept.isEmpty)
            #expect(await !m.phone.sync.hasDue(view, try await m.phone.sync.members(m.family.groupId)))
        }

        /*
         * Let them in, asked for while someone's leaving waits: this phone finishes the leaving first, then lets them in, and a
         * role changes after it. Fails if a manager is told "A manager needs to finish that", or the admission is lost.
         */
        @Test func lettingSomeoneInFinishesTheLeavingFirst() async throws {
            let m = try await Self.left()
            defer { m.phone.done() }
            let henry = try await Self.person(m, "henry@example.com", "Henry Vale")
            let waiting = try #require(try await m.phone.sync.waitingToJoin(m.family.groupId).first { $0.userId == henry.userId.lowercased() })
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.letIn(m.summary, waiting) } == .landed)
            #expect(try Self.marked(m) == [m.grace.userId.lowercased()])
            let members = try await Self.view(m).members
            #expect(members.contains { $0.userId.lowercased() == henry.userId.lowercased() })
            #expect(try m.kept.isEmpty)
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.changeSharing(m.summary, to: .everyone) } == .landed)
        }

        /*
         * Grace replaced her keys on her own device: a manager's phone takes them into the member list along the link her old
         * keys signed, with every folder's key under them, and the family's key when she manages it too. Fails if
         * she is left out of the folders until somebody opens the web, or a folder gets new keys for it.
         */
        @Test(arguments: [false, true])
        func aMembersNewKeysAreTaken(manages: Bool) async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.letIn(m.summary, try await m.waitingGrace()) } == .landed)
            let id = m.grace.userId.lowercased()
            if manages { try m.server.creatorSetsRoles([id: [.members]]) }
            let grace = try m.server.replaceKeys(of: FamilyManageTests.graceEmail)
            m.server.lock.withLock { m.server.manage.rosterCalls = [] }
            #expect(try await Self.due(m) == FamilySync.DueDone(changed: true))
            let entry = try #require(try m.server.lock.withLock { try m.server.creatorChain() }.roster().members.first { $0.userId.lowercased() == id })
            #expect(entry.signingPublicKey == grace.keys.signingPublicKey && entry.status == .active)
            let sent = try #require(m.server.lock.withLock { m.server.manage.rosterCalls }.first)
            let body = try #require(try JSONSerialization.jsonObject(with: sent) as? [String: Any])
            let grants = try #require(body["grants"] as? [[String: Any]])
            #expect(grants.map { ($0["granteeUserId"] as? String)?.lowercased() } == [id])
            #expect((grants.first?["granteeKeyVersion"] as? NSNumber)?.uint64Value == grace.keys.keyVersion)
            #expect(body["rotations"] == nil)
            let seals = body["seals"] as? [[String: Any]] ?? []
            #expect(seals.map { ($0["holderUserId"] as? String)?.lowercased() } == (manages ? [id] : []))
            #expect(seals.allSatisfy { ($0["holderKeyVersion"] as? NSNumber)?.uint64Value == grace.keys.keyVersion })
            #expect(try await Self.due(m) == FamilySync.DueDone())
        }

        /*
         * Grace, a manager, left, and this account has new keys of its own: one member list marks her left and takes them,
         * with a new family key sealed to them, and the folder opens after. Fails if the phone can't sign it, the folder's
         * new key goes to the account's old keys, or the family's key is sealed to it a second time.
         */
        @Test func aDepartureAndTheManagersOwnNewKeysAreOneMemberList() async throws {
            let m = try await Self.left()
            defer { m.phone.done() }
            try m.server.creatorSetsRoles([m.grace.userId.lowercased(): [.members]])
            let own = try m.server.replaceOwnKeys()
            let phone = try await m.family.phone(m.server, renewed: own)
            defer { phone.done() }
            let before = Self.length(m)
            let done = try await Self.due(m, on: phone)
            #expect(done == FamilySync.DueDone(changed: true), "\(done)")
            #expect(try Self.marked(m) == [m.grace.userId.lowercased()] && Self.length(m) == before + 1)
            let entry = try #require(try m.server.lock.withLock { try m.server.creatorChain() }.roster().members.first { $0.userId.lowercased() == own.userId.lowercased() })
            #expect(entry.signingPublicKey == own.keys.signingPublicKey)
            #expect(try await Self.view(m, on: phone).areas.first?.opened == true)
            #expect(try Self.calls(m).last?["succession"] != nil)
            let holders = (try Self.calls(m).last?["seals"] as? [[String: Any]] ?? []).map { ($0["holderUserId"] as? String)?.lowercased() }
            #expect(holders.filter { $0 == own.userId.lowercased() }.count == 1 && Set(holders).count == holders.count)
        }

        /*
         * The account's keys were replaced on another device while this phone stayed unlocked with the earlier ones: it opens
         * the new ones and takes them into the member list. Fails if it signs with what it had open, or needs unlocking again.
         */
        @Test func anOpenPhoneTakesTheAccountsOwnNewKeys() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            _ = try await Self.view(m)
            let own = try m.server.replaceOwnKeys()
            #expect(try await Self.due(m) == FamilySync.DueDone(changed: true))
            let entry = try #require(try m.server.lock.withLock { try m.server.creatorChain() }.roster().members.first { $0.userId.lowercased() == own.userId.lowercased() })
            #expect(entry.signingPublicKey == own.keys.signingPublicKey)
            #expect(try await Self.view(m).areas.first?.opened == true)
        }

        /*
         * The account's own new keys, and the question for the ones before them fails: no answer, a server error, or a page
         * that isn't HushOS's (a Wi-Fi's). Nothing is sent, and the check after the server is back takes the keys. Fails if
         * any of these is read as "there were none", or is still remembered as that once the server answers.
         */
        @Test(arguments: [(0, false), (503, false), (200, false), (200, true)])
        func earlierKeysNobodyAnsweredForAreNotNone(status: Int, open: Bool) async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let own = try m.server.replaceOwnKeys()
            // Unlocked with the new keys, or open since before they were replaced.
            let phone = open ? m.phone : try await m.family.phone(m.server, renewed: own)
            defer { if !open { phone.done() } }
            m.server.lock.withLock {
                m.server.manage.rosterCalls = []
                m.server.historyAnswer = (status, [:])
            }
            _ = try? await Self.due(m, on: phone)
            #expect(m.server.lock.withLock { m.server.manage.rosterCalls }.isEmpty)
            m.server.lock.withLock { m.server.historyAnswer = nil }
            #expect(try await Self.due(m, on: phone) == FamilySync.DueDone(changed: true))
            let entry = try #require(try m.server.lock.withLock { try m.server.creatorChain() }.roster().members.first { $0.userId.lowercased() == own.userId.lowercased() })
            #expect(entry.signingPublicKey == own.keys.signingPublicKey)
            #expect(try await Self.view(m, on: phone).areas.first?.opened == true)
        }

        /*
         * One of the account's earlier keys comes back damaged. The same damage in a second answer sends the person to
         * support, on the family's page and for a rename; damage that differs from answer to answer, or a single bad one,
         * doesn't. Fails if the page shows the core's sentence, or if support is named before it is sure.
         */
        @Test func aPartOfTheAccountThatStaysShutIsSaid() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let own = try m.server.replaceOwnKeys()
            let phone = try await m.family.phone(m.server, renewed: own)
            defer { phone.done() }
            // Sealed under another account key: well formed, and not this account's to open.
            func damage() async throws {
                let envelope = try await onLargeStack { try identityCreate(userId: own.userId, accountKey: randomBytes(length: 32), keyVersion: 1) }
                m.server.lock.withLock { m.server.historyAnswer = (200, ["identities": [Auth.json(envelope)]]) }
            }
            func said() async -> String? {
                guard case .failed(let words) = await phone.sync.sync(m.summary) else { return nil }
                return words
            }
            func rename() async -> String? {
                do { _ = try await phone.vault.changeSigners(); return nil } catch { return error.localizedDescription }
            }
            let support = "Part of your account couldn’t be opened. If this stays, contact support."
            try await damage()
            #expect(await said() == "Something went wrong. Try again.")
            try await damage()
            #expect(await rename() == "HushOS couldn’t check who wrote this, so nothing was changed. Try again later.")
            #expect(await said() == support)
            #expect(await rename() == support)
            m.server.lock.withLock { m.server.historyAnswer = nil }
            #expect(await rename() == nil)
        }

        /*
         * Six people's new keys, this account's last on the server's list: five a call, its own in the first. Fails if they go
         * in one call, whose folder keys wouldn't fit, or if its own wait for a call it can't sign without them.
         */
        @Test func onesOwnNewKeysGoInTheFirstCall() {
            let others = (1...5).map { "00000000-0000-4000-8000-00000000000\($0)" }
            let me = "00000000-0000-4000-8000-000000000009"
            #expect(FamilySync.newKeysCalls(others + [me], me: me) == [[me] + others.prefix(4), [others[4]]])
        }

        /*
         * Grace started her account over: no link leads to her keys, so they never go on the list, and aren't tried at every
         * check. A departure beside it waits too, and nothing says so nor goes out before it, not this account's own new keys
         * either: the page offers Continue, which takes her back in over the keys served now, marks who left on the same list
         * and gives every folder new keys. She managed the family, and doesn't over keys nobody checked. Fails if the
         * server's word alone changes an entry, or Continue needs a second list.
         */
        @Test func keysNoLinkLeadsToAreNeverTaken() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.letIn(m.summary, try await m.waitingGrace()) } == .landed)
            let id = m.grace.userId.lowercased()
            try m.server.creatorSetsRoles([id: [.members]])
            let now = try m.server.replaceKeys(of: FamilyManageTests.graceEmail)
            m.server.lock.withLock {
                m.server.manage.landsKeys = true
                m.server.manage.links = [:]
                m.server.manage.rosterCalls = []
                m.server.dueRotations = [m.family.workspaceId]
            }
            #expect(try await Self.due(m) == FamilySync.DueDone())
            let view = try await Self.view(m)
            #expect(await m.phone.sync.hasDue(view, try await m.phone.sync.members(m.family.groupId)) == false)
            _ = try m.server.replaceOwnKeys()
            m.server.lock.withLock { m.server.dueMarkLeft = [m.family.creator.userId.lowercased()] }
            #expect(try await Self.due(m).said == [])
            #expect(await m.phone.sync.accountsChanged(m.family.groupId) == [id])
            #expect(m.server.lock.withLock { m.server.manage.rosterCalls.isEmpty && m.server.manage.areaRotationCalls.isEmpty })

            let grace = FamilyMemberRef(userId: id, email: FamilyManageTests.graceEmail, name: "Grace Hopper")
            #expect(try await m.phone.sync.letBackIn(m.summary, [grace]) == .landed(lostRole: [grace], left: []))
            #expect(m.server.lock.withLock { m.server.manage.rosterCalls }.count == 1)
            let members = try m.server.lock.withLock { try m.server.creatorChain() }.roster().members
            let entry = try #require(members.first { $0.userId.lowercased() == id })
            #expect(entry.signingPublicKey == now.keys.signingPublicKey && entry.status == .active && entry.roles.isEmpty)
            #expect(members.first { $0.userId.lowercased() == m.family.creator.userId.lowercased() }?.status == .left)
            #expect(await m.phone.sync.accountsChanged(m.family.groupId).isEmpty)
            #expect(try await Self.due(m) == FamilySync.DueDone())

            // Pressed for her again after she left: she is marked left, not let back in.
            for area in try await Self.view(m).areas {
                guard let running = area.rotation else { continue }
                _ = try await m.phone.sync.walk(m.summary.id, WalkTarget(workspaceId: area.workspaceId, rotationId: running.id, nodeId: running.nodeId,
                                                                         targetEpoch: running.targetEpoch))
            }
            _ = try m.server.replaceKeys(of: FamilyManageTests.graceEmail)
            m.server.lock.withLock {
                m.server.manage.links = [:]
                m.server.dueMarkLeft = [id]
            }
            #expect(try await m.phone.sync.letBackIn(m.summary, [grace]) == .landed(lostRole: [], left: [grace]))
            let after = try m.server.lock.withLock { try m.server.creatorChain() }.roster().members
            #expect(after.first { $0.userId.lowercased() == id }.map { [$0.status == .left, $0.signingPublicKey == now.keys.signingPublicKey] } == [true, true])
        }

        /*
         * The account's keys were replaced on another device, and the creator took them into the member list before this phone,
         * open with the earlier ones, looked again: the page never says the account is wrong there, now or after a restart.
         * With no answer about its keys nothing is accepted. Fails if the list is judged, for good, by the keys the phone
         * happened to have open.
         */
        @Test func aListNamingOnesOwnNewKeysIsRightFromTheStart() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let own = try m.server.replaceOwnKeys()
            try m.server.creatorEdits(own.userId) { $0 = try own.entry($0.roles, since: $0.sinceVersion) }
            m.server.lock.withLock {
                m.server.dueFoldIn = []
                m.server.identityAnswer = (503, ["message": "No."])
            }
            let unsure = await m.phone.sync.syncRevised(m.summary)
            #expect(unsure.cause == .noAnswer, "\(unsure.state)")
            m.server.lock.withLock { m.server.identityAnswer = nil }
            #expect(try await Self.view(m).ownEntryWrong == false)
            let next = try await m.family.phone(m.server, renewed: own, records: m.phone.records, guards: m.phone.guards)
            #expect(try await Self.view(m, on: next).ownEntryWrong == false)
        }

        /*
         * This phone found no link to Grace's keys. A manager let her back in on the web, and she then replaced those keys,
         * which this phone never saw in between: they are taken in. Fails if what was found about one entry is held against
         * the next.
         */
        @Test func anotherEntryIsLookedAtAnew() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.letIn(m.summary, try await m.waitingGrace()) } == .landed)
            let changed = try m.server.replaceKeys(of: FamilyManageTests.graceEmail)
            m.server.lock.withLock { m.server.manage.links = [:] }
            #expect(try await Self.due(m) == FamilySync.DueDone())
            #expect(await !m.phone.sync.hasDue(try await Self.view(m), try await m.phone.sync.members(m.family.groupId)))
            try m.server.creatorEdits(changed.userId) { $0 = try changed.entry($0.roles, since: $0.sinceVersion) }
            m.server.lock.withLock { m.server.dueFoldIn = [] }
            let again = try m.server.replaceKeys(of: FamilyManageTests.graceEmail)
            #expect(await m.phone.sync.hasDue(try await Self.view(m), try await m.phone.sync.members(m.family.groupId)))
            #expect(try await Self.due(m) == FamilySync.DueDone(changed: true))
            let entry = try #require(try m.server.lock.withLock { try m.server.creatorChain() }.roster().members.first { $0.userId.lowercased() == again.userId.lowercased() })
            #expect(entry.signingPublicKey == again.keys.signingPublicKey)
        }

        /*
         * Another manager's device marks her left first: this one reads the family again and says nothing. Fails if the one who
         * lost is told a refusal, or marks her again over it.
         */
        @Test func anotherManagersMarkingFirstIsQuiet() async throws {
            let m = try await Self.left()
            defer { m.phone.done() }
            let (server, grace) = (m.server, m.grace.userId.lowercased())
            Self.script(m, [{
                _ = try? server.replaceKeys(leaving: grace)
                server.lock.withLock { server.dueMarkLeft = [] }
                return (409, ["code": "stale", "message": "Another change to the family landed first."])
            }])
            let before = Self.length(m)
            #expect(try await Self.due(m) == FamilySync.DueDone(changed: true))
            #expect(Self.length(m) == before + 1)
            #expect(try Self.marked(m) == [grace])
            #expect(try Self.calls(m).count == 1 && m.kept.isEmpty)
        }

        /*
         * Stopped anywhere: before it was sent, with no answer, or landed with its answer lost. The next process carries on from
         * the one kept call. Fails if a second list marking her is signed beside the first, or the leaving never ends.
         */
        @Test(arguments: ["before sending", "no answer", "answer lost"])
        func aMarkingStoppedPartWayIsCarriedOn(how: String) async throws {
            let m = try await Self.left()
            defer { m.phone.done() }
            let before = Self.length(m)
            let server = m.server
            switch how {
            case "before sending":
                struct Stopped: Error {}
                await #expect(throws: Stopped.self) { try await FamilySync.$afterKeeping.withValue({ throw Stopped() }) { try await Self.due(m) } }
            case "no answer":
                Self.script(m, Array(repeating: Self.noAnswer, count: 12))
                #expect(try await Self.due(m) == FamilySync.DueDone())
            default:
                Self.script(m, [{
                    server.lock.withLock {
                        let sent = (try? JSONSerialization.jsonObject(with: server.manage.rosterCalls.last ?? Data())) as? [String: Any] ?? [:]
                        _ = server.apply(sent, userId: "")
                    }
                    return Self.noAnswer()
                }] + Array(repeating: Self.noAnswer, count: 12))
                _ = try await Self.due(m)
            }
            Self.script(m, [])
            let next = try await m.family.phone(server, records: m.phone.records, guards: m.phone.guards)
            defer { next.done() }
            _ = try await Self.view(m, on: next)
            #expect(try await Self.due(m, on: next).said.isEmpty)
            #expect(try Self.marked(m) == [m.grace.userId.lowercased()])
            #expect(Self.length(m) == before + 1, "marked by more than one list")
            #expect(Set(try Self.calls(m).map { try JSONSerialization.data(withJSONObject: $0["roster"] ?? [:], options: .sortedKeys) }).count == 1, "signed again beside the kept one")
            #expect(try m.kept.isEmpty)
        }

        /*
         * Someone else leaves while the first is being marked: the server refuses a list that marks only one, and both are
         * marked on the next. Fails if the phone stops at its own refusal and tells the manager a manager is needed.
         */
        @Test func oneMoreLeavingMeanwhileIsMarkedToo() async throws {
            let m = try await Self.left()
            defer { m.phone.done() }
            let (server, grace) = (m.server, m.grace.userId.lowercased())
            server.lock.withLock { server.dueMarkLeft = [] }
            let henry = try await Self.person(m, "henry@example.com", "Henry Vale")
            let waiting = try #require(try await m.phone.sync.waitingToJoin(m.family.groupId).first { $0.userId == henry.userId.lowercased() })
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.letIn(m.summary, waiting) } == .landed)
            let both = [grace, henry.userId.lowercased()].sorted()
            server.lock.withLock { server.dueMarkLeft = [grace] }
            Self.script(m, [{ server.lock.withLock { server.dueMarkLeft = both }; return nil }])
            #expect(try await Self.due(m) == FamilySync.DueDone(changed: true))
            #expect(try Self.marked(m) == both)
        }

        /*
         * The server answers every marking with "someone left": three calls are signed, then it is said, and nothing stays kept.
         * Fails if finishing the leaving starts again inside itself, a new signed call for every answer.
         */
        @Test func aServerThatKeepsSayingSomeoneLeftIsAskedThreeTimes() async throws {
            let m = try await Self.left()
            defer { m.phone.done() }
            let before = Self.length(m)
            Self.script(m, Array(repeating: { (409, ["code": "left-due", "message": "Someone left the family."]) }, count: 8))
            #expect(try await Self.due(m).said == [ManageWords.keepsChanging(m.summary.name)])
            #expect(try Self.calls(m).count == 3 && m.kept.isEmpty && Self.length(m) == before)
        }

        /*
         * A folder deleted from the family owes nobody new keys: only the live ones are gathered. Fails if a deleted folder is
         * asked for, which the server no longer serves, and the leaving can never be finished.
         */
        @Test func aDeletedFolderIsNotGathered() async throws {
            let m = try await Self.left()
            defer { m.phone.done() }
            let grace = m.grace.userId.lowercased()
            m.server.lock.withLock { m.server.dueMarkLeft = [] }
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.deleteFolder(m.summary, workspaceId: m.family.workspaceId) } == .landed)
            m.server.lock.withLock { m.server.dueMarkLeft = [grace] }
            #expect(try await Self.due(m) == FamilySync.DueDone(changed: true))
            #expect(try Self.marked(m) == [grace])
            #expect((try Self.calls(m).last?["rotations"] as? [Any])?.isEmpty != false)
        }

        /*
         * A refusal is said while someone is still due, and not once somebody else finished it. Fails if a phone that can't
         * finish it is silent, or one that needn't says so.
         */
        @Test(arguments: [true, false]) func aRefusalIsSaidOnlyWhileItIsStillDue(stillDue: Bool) async throws {
            let m = try await Self.left()
            defer { m.phone.done() }
            let server = m.server
            Self.script(m, [{
                if !stillDue { server.lock.withLock { server.dueMarkLeft = [] } }
                return (400, ["code": "invalid", "message": "The change was refused.", "data": ["reason": "roster-chain"]])
            }])
            let done = try await Self.due(m)
            #expect(done.said.isEmpty == !stillDue)
            #expect(try m.kept.isEmpty)
        }

        /*
         * A folder owed new keys (a share or link stopped in it) gets them once. Fails if a manager's phone leaves it to another
         * device, or goes on replacing keys the server no longer asks for.
         */
        @Test func aFolderOwedNewKeysGetsThemOnce() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            m.server.lock.withLock { m.server.manage.landsKeys = true; m.server.dueRotations = [m.family.workspaceId] }
            #expect(try await Self.due(m) == FamilySync.DueDone(changed: true))
            #expect(try await Self.due(m) == FamilySync.DueDone())
            #expect(m.server.lock.withLock { m.server.manage.areaRotationCalls.count } == 1)
            #expect(try await Self.view(m).areas.first?.opened == true)
        }

        /*
         * The server serves a previous top-folder key that doesn't open while the walk runs: put again for that run, from the key
         * this phone held itself, and asked for no more. Fails if someone given only the new key can't read what the walk hasn't
         * reached, or the phone puts it again at every check.
         */
        @Test func aPreviousTopFolderKeyThatDoesNotOpenIsPutAgain() async throws {
            let m = try await Self.left()
            defer { m.phone.done() }
            #expect(try await Self.due(m).changed)
            let (server, root) = (m.server, m.family.rootId)
            let good = try #require(server.node(root)?.prevKeyEnvelope)
            let run = try #require(server.lock.withLock { server.rotations.runs[root]?.id })
            let junk = base64urlEncode(bytes: Data(repeating: 7, count: try base64urlDecode(value: good).count))
            server.lock.withLock { server.change(root) { $0["prevKeyEnvelope"] = junk } }
            #expect(await m.phone.sync.hasDue(try await Self.view(m), nil))
            _ = try await Self.due(m)
            #expect(server.lock.withLock { server.manage.previousRoots } == [run])
            #expect(server.node(root)?.prevKeyEnvelope != junk)
            #expect(await !m.phone.sync.hasDue(try await Self.view(m), nil), "still doesn't open")
        }

        /*
         * That key is refused right after someone was marked left: the leaving is still told, so the family is read again.
         * Fails if a step that failed last loses what landed before it.
         */
        @Test func aPreviousKeyRefusedKeepsWhatLandedBeforeIt() async throws {
            let m = try await Self.left()
            defer { m.phone.done() }
            let (server, root) = (m.server, m.family.rootId)
            let before = server.node(root)?.prevKeyEnvelope
            server.lock.withLock {
                server.manage.previousRootAnswer = (503, ["message": "HushOS is temporarily unavailable."])
                // Once the marking landed, the folder's previous key is served as something that doesn't open.
                server.manage.beforeAnswer = { _, _ in
                    guard let served = server.node(root)?.prevKeyEnvelope, served != before, let size = try? base64urlDecode(value: served).count else { return }
                    server.lock.withLock { server.change(root) { $0["prevKeyEnvelope"] = base64urlEncode(bytes: Data(repeating: 7, count: size)) } }
                }
            }
            let done = try await Self.due(m)
            #expect(server.lock.withLock { server.manage.previousRoots.count } == 1, "nothing was put again")
            #expect(done.changed && done.said.isEmpty)
            #expect(try Self.marked(m) == [m.grace.userId.lowercased()])
        }

        /*
         * What a server goes on naming, after it refused the work or took it, waits for a check half a minute on. Fails if every
         * check signs new keys for the whole family again, or none ever does.
         */
        @Test(arguments: [true, false]) func aServerThatGoesOnNamingItIsNotAnsweredAtEveryCheck(refused: Bool) async throws {
            let m = try await Self.left()
            defer { m.phone.done() }
            let grace = m.grace.userId.lowercased()
            if refused { Self.script(m, [{ (400, ["code": "invalid", "message": "The change was refused.", "data": ["reason": "roster-chain"]]) }]) }
            #expect(await m.phone.sync.dueNow(try await Self.view(m), try await m.phone.sync.members(m.family.groupId)))
            #expect(try await Self.due(m).changed == !refused)
            m.server.lock.withLock { m.server.dueMarkLeft = [grace] }
            let (view, detail) = (try await Self.view(m), try await m.phone.sync.members(m.family.groupId))
            #expect(await m.phone.sync.hasDue(view, detail))
            #expect(await !m.phone.sync.dueNow(view, detail), "asked for again right after")
            let later = Date().addingTimeInterval(FamilySync.dueRest + 1)
            #expect(await FamilySync.$clock.withValue({ later }) { await m.phone.sync.dueNow(view, detail) }, "never asked for again")
        }

        /*
         * Let them in, kept with no answer, meets someone's leaving that the server won't take: they are told once, that Henry
         * wasn't let in, and one marking is signed. Fails if the same check says the leaving's refusal beside it or signs the
         * marking twice; or if the refusal is never said once it stands alone.
         */
        @Test func aKeptChangeALeavingHoldsUpIsToldOnce() async throws {
            let m = try await Self.left()
            defer { m.phone.done() }
            let henry = try await Self.person(m, "henry@example.com", "Henry Vale")
            let waiting = try #require(try await m.phone.sync.waitingToJoin(m.family.groupId).first { $0.userId == henry.userId.lowercased() })
            m.server.lock.withLock { m.server.manage.admitAnswers = Array(repeating: { _ in Self.noAnswer() }, count: 3) }
            guard case .pending = try await FamilyManageTests.quickly({ try await m.phone.sync.letIn(m.summary, waiting) }) else {
                Issue.record("no answer wasn't pending"); return
            }
            let refusal: @Sendable () -> (Int, Any)? = { (400, ["code": "invalid", "message": "The change was refused.", "data": ["reason": "roster-chain"]]) }
            Self.script(m, Array(repeating: refusal, count: 4))
            let done = try await Self.due(m)
            let told = try await m.phone.sync.keptEnds()
            #expect(told.map(\.end) == [.stale] && told.map(\.route) == [.admit(userId: henry.userId.lowercased())])
            #expect(done.said.isEmpty && done.refused)
            #expect(m.server.lock.withLock { m.server.manage.rosterCalls.count } == 1, "the marking was signed twice")
            #expect(try m.kept.isEmpty)
            try await m.phone.sync.dropKeptEnds(told)
            #expect(try await Self.due(m).said.count == 1)
        }

        /* Someone who doesn't manage the family has nothing due, whatever a server names. Fails if a member's phone signs lists. */
        @Test func aPlainMemberHasNothingDue() async throws {
            let family = try await onLargeStack { try FamilyFixture() }
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted(let view) = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            server.lock.withLock { server.dueMarkLeft = [family.creator.userId.lowercased()]; server.dueRotations = [family.workspaceId] }
            #expect(await !phone.sync.hasDue(view, try await phone.sync.members(family.groupId)))
            #expect(try await phone.sync.runDue(family.summary).changed == false)
            #expect(server.callBodies.isEmpty)
        }
    }
}
