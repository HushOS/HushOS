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
                guard case .failed(let words, _) = await phone.sync.sync(m.summary) else { return nil }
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

        /* The phone's account upgraded to version 3 keys on another device, and a phone of theirs since. */
        private static func upgraded(_ m: Managed) async throws -> (own: FamilyPerson, phone: FamilyFixture.Phone) {
            let own = try m.server.replaceOwnKeys(upgrading: true)
            return (own, try await m.family.phone(m.server, renewed: own))
        }

        /* This account takes managing from the creator, who keeps billing: it alone manages the family, under the new key that call brings. */
        private static func creatorStopsManaging(_ m: Managed, on phone: FamilyFixture.Phone) async throws {
            let creator = m.family.creator.userId
            #expect(try await FamilyManageTests.quickly { try await phone.sync.changeRole(m.summary, userId: creator, first: "Sam", change: .take) } == .landed)
        }

        /* `userId`'s key version on each list sent, and whether it sets who may share. */
        private static func lists(_ m: Managed, _ userId: String) throws -> [(version: UInt64?, sets: Bool)] {
            try m.server.lock.withLock { m.server.manage.rosterCalls }.map { data in
                let body = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
                let wire = try #require(body["roster"] as? [String: Any])
                let roster = try rosterParse(statement: try base64urlDecode(value: try #require(wire["statement"] as? String)))
                return (roster.members.first { $0.userId.lowercased() == userId.lowercased() }?.keyVersion, !roster.policies.isEmpty)
            }
        }

        /*
         * The only manager upgraded to version 3 keys: their phone puts them on the list at its next check, and the family's own
         * key changes to the larger size right after, with no list of its own; the change after it is signed with that key.
         * Fails if the key stays small, or a second one is made.
         */
        @Test func theFamilysKeyGrowsOnceItsManagerHasUpgraded() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            try await Self.creatorStopsManaging(m, on: m.phone)
            m.server.lock.withLock { m.server.manage.rosterCalls = [] }
            let (own, phone) = try await Self.upgraded(m)
            defer { phone.done() }
            #expect(try await Self.due(m, on: phone) == FamilySync.DueDone(changed: true))
            #expect(try Self.lists(m, own.userId).map(\.version) == [own.keys.keyVersion])
            let sent = try #require(m.server.lock.withLock { m.server.manage.keySuccessions }.first)
            #expect(Set(sent.keys) == ["expectedRevision", "succession", "seals"])
            let key = try m.server.lock.withLock { try m.server.creatorChain() }.groupKey()
            #expect(try base64urlDecode(value: key.mlDsaPublicKey).count == 2592, "not an ML-DSA-87 key")
            #expect(await !phone.sync.hasDue(try await Self.view(m, on: phone), try await phone.sync.members(m.family.groupId)))
            #expect(try await Self.due(m, on: phone) == FamilySync.DueDone())
            #expect(try await FamilyManageTests.quickly { try await phone.sync.changeSharing(m.summary, to: .everyone) } == .landed)
            #expect(m.server.lock.withLock { m.server.manage.keySuccessions.count } == 1)
        }

        /*
         * The creator manages the family too, still on version 2 keys: its key changes all the same, and they get it under the
         * keys they have. An answer without their keys changes nothing, and it is tried again. Fails if their not opening HushOS
         * keeps the family's key small, or they are left without it.
         */
        @Test func aManagerWhoHasntUpgradedGetsTheLargerKeyToo() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (own, phone) = try await Self.upgraded(m)
            defer { phone.done() }
            m.server.lock.withLock { m.server.creatorRow = { row in
                var keys = row["identity"] as? [String: Any] ?? [:]
                keys["kemPublicKey"] = nil
                row["identity"] = keys
            } }
            _ = try await Self.due(m, on: phone)
            #expect(m.server.lock.withLock { m.server.manage.keySuccessions }.isEmpty)
            m.server.lock.withLock { m.server.creatorRow = nil }
            #expect(await phone.sync.hasDue(try await Self.view(m, on: phone), try await phone.sync.members(m.family.groupId)))
            #expect(try await FamilyManageTests.quickly { try await phone.sync.listNewKeys(m.summary, [.init(people: [own.userId.lowercased()])]) } == nil)
            // Not while a folder's key change is running.
            var running = try await Self.view(m, on: phone)
            #expect(try await phone.sync.largerKeyDue(running))
            for at in running.areas.indices { running.areas[at].rotating = true }
            #expect(try await !phone.sync.largerKeyDue(running))
            let other = try await m.family.phone(m.server, renewed: own)
            defer { other.done() }
            _ = try await Self.view(m, on: other)
            #expect(try await Self.due(m, on: phone).changed)
            let sent = try #require(m.server.lock.withLock { m.server.manage.keySuccessions }.first)
            let holders = try #require(sent["seals"] as? [[String: Any]]).compactMap { ($0["holderUserId"] as? String)?.lowercased() }
            #expect(Set(holders) == [own.userId.lowercased(), m.family.creator.userId.lowercased()])
            // Another phone of theirs, on the way to make one as well, sees it was changed since and makes none.
            guard case .later = try await other.sync.openGroupKey(m.family.groupId, identities: try await other.sync.fetchIdentities(m.family.groupId)) else {
                Issue.record("not seen")
                return
            }
            _ = try await Self.due(m, on: other)
            #expect(await !other.sync.hasDue(try await Self.view(m, on: other), try await other.sync.members(m.family.groupId)))
            #expect(m.server.lock.withLock { m.server.manage.keySuccessions.count } == 1)
        }

        /*
         * The answer to the family key's own change says this account isn't in the family any more: what was opened of it goes at
         * once. Fails if that waits for another answer to say so.
         */
        @Test func aRemovalToldByTheFamilyKeysOwnChangeIsTaken() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (_, phone) = try await Self.upgraded(m)
            defer { phone.done() }
            m.server.lock.withLock { m.server.manage.successionAnswer = (404, ["code": "not-member", "message": "You are not in this group."]) }
            #expect(try await Self.due(m, on: phone).wiped)
            #expect(await phone.sync.acceptedChain(m.family.groupId) == nil)
        }

        /*
         * Grace upgraded, and who may share is changed before anything put her keys on the list: they go on first, by a list of
         * their own, and the change over it. With no link to her keys the change is made over the list there is, once. Fails if
         * the change is made around keys that could be taken, or never lands beside some that can't.
         */
        @Test(arguments: [true, false])
        func aChangeListsNewKeysFirst(linked: Bool) async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.letIn(m.summary, try await m.waitingGrace()) } == .landed)
            let before = m.grace.keys.keyVersion
            let grace = try m.server.replaceKeys(of: FamilyManageTests.graceEmail, upgrading: true)
            m.server.lock.withLock {
                m.server.manage.rosterCalls = []
                if !linked { m.server.manage.links = [:] }
            }
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.changeSharing(m.summary, to: .everyone) } == .landed)
            let lists = try Self.lists(m, grace.userId)
            #expect(lists.map(\.version) == (linked ? [grace.keys.keyVersion, grace.keys.keyVersion] : [before]))
            #expect(lists.map(\.sets) == (linked ? [false, true] : [true]))
            #expect(try m.kept.isEmpty)
            #expect(await m.phone.sync.accountsChanged(m.family.groupId) == (linked ? [] : [grace.userId.lowercased()]))
        }

        /*
         * An invitation just after one's own upgrade: the new keys go on the list first, since it counts under the keys the list
         * names. Fails if it can't be signed.
         */
        @Test func anInvitationWaitsForOnesOwnNewKeys() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (own, phone) = try await Self.upgraded(m)
            defer { phone.done() }
            try await FamilyManageTests.quickly { try await phone.sync.invite(m.summary, email: "ada@example.com", manages: true) }
            #expect(try Self.lists(m, own.userId).map(\.version) == [own.keys.keyVersion])
            #expect(m.server.lock.withLock { m.server.manage.invites }.map { $0["email"] as? String } == ["ada@example.com"])
        }

        /*
         * Grace is owed a folder's key, and she and this account have upgraded since: the server takes no member list while she
         * is, and her key can be sealed to the listed keys alone. So hers go on the list in the same call as this account's.
         * Fails if a list without her is kept, which can't land and holds up every change after it.
         */
        @Test func whoeverIsOwedAKeyGoesOnTheListWithTheOneWhoInvites() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.letIn(m.summary, try await m.waitingGrace()) } == .landed)
            let grace = try m.server.replaceKeys(of: FamilyManageTests.graceEmail, upgrading: true)
            let (own, phone) = try await Self.upgraded(m)
            defer { phone.done() }
            m.server.lock.withLock {
                m.server.manage.rosterCalls = []
                m.server.manage.asksGrants = true
                m.server.dueGrants = [["workspaceId": m.family.workspaceId, "userId": grace.userId.lowercased()]]
            }
            try await FamilyManageTests.quickly { try await phone.sync.invite(m.summary, email: "ada@example.com", manages: true) }
            #expect(try Self.lists(m, own.userId).map(\.version) == [own.keys.keyVersion])
            #expect(try Self.lists(m, grace.userId).map(\.version) == [grace.keys.keyVersion])
            #expect(m.server.lock.withLock { m.server.manage.invites.count } == 1)
        }

        /*
         * The same, with no link to Grace's keys: nothing is kept that can't land, and Continue is offered. Fails if this
         * account's own keys are signed onto a list the server would never take.
         */
        @Test func nothingIsKeptWhileAKeyIsOwedToSomebodyNoLinkLeadsTo() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.letIn(m.summary, try await m.waitingGrace()) } == .landed)
            let grace = try m.server.replaceKeys(of: FamilyManageTests.graceEmail, upgrading: true)
            let (_, phone) = try await Self.upgraded(m)
            defer { phone.done() }
            m.server.lock.withLock {
                m.server.manage.links[grace.userId.lowercased()] = nil
                m.server.manage.rosterCalls = []
                m.server.manage.asksGrants = true
                m.server.dueGrants = [["workspaceId": m.family.workspaceId, "userId": grace.userId.lowercased()]]
            }
            // The second time as well, where it is known by then.
            for _ in 0 ..< 2 {
                await #expect(throws: FamilyFailure(message: ManageWords.accountChanged("Grace"))) {
                    try await FamilyManageTests.quickly { try await phone.sync.invite(m.summary, email: "ada@example.com", manages: true) }
                }
                #expect(try await FamilyManageTests.quickly { try await phone.sync.changeSharing(m.summary, to: .everyone) } == .refused(ManageWords.accountChanged("Grace")))
                #expect(m.server.lock.withLock { m.server.manage.rosterCalls }.isEmpty)
            }
            #expect(await phone.sync.accountsChanged(m.family.groupId) == [grace.userId.lowercased()])
            // The page offers it: no notice comes with every check.
            #expect(try await Self.due(m, on: phone).said.isEmpty)
        }

        /*
         * Grace is owed a folder's key and only Continue takes her new keys in: another change says so and isn't kept, the first
         * time and once it is known, and a removal that has to take somebody's managing first ends with it. Continue then lands.
         * Fails if one is kept that the server never takes, which holds up Continue as well.
         */
        @Test func nothingIsKeptThatWaitsForContinue() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.letIn(m.summary, try await m.waitingGrace()) } == .landed)
            let grace = try m.server.replaceKeys(of: FamilyManageTests.graceEmail)
            m.server.lock.withLock {
                m.server.manage.links[grace.userId.lowercased()] = nil
                m.server.manage.rosterCalls = []
                m.server.manage.asksGrants = true
                m.server.dueGrants = [["workspaceId": m.family.workspaceId, "userId": grace.userId.lowercased()]]
            }
            let words = ManageWords.accountChanged("Grace")
            for _ in 0 ..< 2 {
                #expect(try await FamilyManageTests.quickly { try await m.phone.sync.changeSharing(m.summary, to: .everyone) } == .refused(words))
                #expect(try m.kept.isEmpty)
            }
            let creator = try #require(try await Self.view(m).members.first { $0.userId.lowercased() == m.family.creator.userId.lowercased() })
            let removed = try await FamilyManageTests.quickly { try await m.phone.sync.removeMember(m.summary, creator, first: "Sam", demoteFirst: true) }
            #expect(removed == .failed(words))
            // Kept from before, it isn't gone on with at every look either.
            try await Self.goesOnToAnEnd(m, on: m.phone, creator)
            #expect(m.server.lock.withLock { m.server.manage.rosterCalls }.isEmpty)
            let back = FamilyMemberRef(userId: grace.userId, email: FamilyManageTests.graceEmail, name: "Grace Hopper")
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.letBackIn(m.summary, [back]) } == .landed(lostRole: [], left: []))
        }

        /*
         * The same removal by an account that upgraded too: its own keys can't go on the list before Grace's, so it ends with the
         * same words. Fails if it waits for something that never comes by itself.
         */
        @Test func aRemovalEndsWhereOnesOwnKeysWaitForContinue() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.letIn(m.summary, try await m.waitingGrace()) } == .landed)
            let grace = try m.server.replaceKeys(of: FamilyManageTests.graceEmail)
            let (_, phone) = try await Self.upgraded(m)
            defer { phone.done() }
            m.server.lock.withLock {
                m.server.manage.links[grace.userId.lowercased()] = nil
                m.server.manage.asksGrants = true
                m.server.dueGrants = [["workspaceId": m.family.workspaceId, "userId": grace.userId.lowercased()]]
            }
            let creator = try #require(try await Self.view(m, on: phone).members.first { $0.userId.lowercased() == m.family.creator.userId.lowercased() })
            let removed = try await FamilyManageTests.quickly { try await phone.sync.removeMember(m.summary, creator, first: "Sam", demoteFirst: true) }
            #expect(removed == .failed(ManageWords.accountChanged("Grace")))
            try await Self.goesOnToAnEnd(m, on: phone, creator)
        }

        /*
         * Everyone's new keys have to go on the list at once, this account's own among them, and no link leads to Grace's, who
         * is owed nothing: every change says that Grace's come first, and nothing is kept. Fails if one is refused without
         * saying why, or tried over and over.
         */
        @Test func whereEveryonesKeysGoAtOnceOneWithoutALinkIsSaidFirst() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.letIn(m.summary, try await m.waitingGrace()) } == .landed)
            let grace = try m.server.replaceKeys(of: FamilyManageTests.graceEmail)
            m.server.lock.withLock { m.server.manage.links[grace.userId.lowercased()] = nil }
            let phone = m.phone
            _ = try await Self.due(m)
            _ = try m.server.replaceOwnKeys(upgrading: true)
            // One folder and two people never are too many for the core: the limit here is the app's alone.
            await phone.sync.bringing(0)
            m.server.lock.withLock { m.server.manage.rosterCalls = [] }
            let first = ManageWords.accountChanged("Grace")
            let creator = try #require(try await Self.view(m, on: phone).members.first { $0.userId.lowercased() == m.family.creator.userId.lowercased() })
            #expect(try await FamilyManageTests.quickly { try await phone.sync.changeSharing(m.summary, to: .everyone) } == .refused(first))
            await #expect { try await FamilyManageTests.quickly { try await phone.sync.invite(m.summary, email: "ada@example.com", manages: true) } } throws: {
                ($0 as? FamilyFailure)?.message == first
            }
            let removed = try await FamilyManageTests.quickly { try await phone.sync.removeMember(m.summary, creator, first: "Sam", demoteFirst: true) }
            #expect(removed == .failed(first))
            #expect(m.server.lock.withLock { m.server.manage.rosterCalls.isEmpty && m.server.manage.invites.isEmpty })
            #expect(try phone.records.removals(userId: m.me, groupId: m.family.groupId).isEmpty)
        }

        /*
         * The same, and the one being removed has new keys: they'd have to go on the list with everyone's, which the removal
         * holds up. It ends with words, and goes through once the next check has listed them. Fails if it waits for ever.
         */
        @Test func theRemovalOfSomebodyWhoseKeysGoWithEveryonesEndsWithWords() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.letIn(m.summary, try await m.waitingGrace()) } == .landed)
            let id = m.grace.userId.lowercased()
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.changeRole(m.summary, userId: id, first: "Grace", change: .grant) } == .landed)
            _ = try m.server.replaceKeys(of: FamilyManageTests.graceEmail, upgrading: true)
            let (_, phone) = try await Self.upgraded(m)
            defer { phone.done() }
            await phone.sync.bringing(0)
            func remove() async throws -> RemovalEnd {
                let member = try #require(try await Self.view(m, on: phone).members.first { $0.userId.lowercased() == id })
                return try await FamilyManageTests.quickly { try await phone.sync.removeMember(m.summary, member, first: "Grace", demoteFirst: true) }
            }
            #expect(try await remove() == .failed(RemovalWords.tryAgain))
            #expect(try phone.records.removals(userId: m.me, groupId: m.family.groupId).isEmpty)
            _ = try await FamilyManageTests.quickly { try await phone.sync.runDue(m.summary) }
            await phone.sync.bringing(FamilySync.maxGrantsPerCall)
            #expect(try await remove() == .removed)
        }

        /*
         * More people than one call takes have new keys, and the first call waits for Continue: this account's own are in it,
         * which sign the next. Fails if that one is tried all the same, and says that it was refused at every check.
         */
        @Test func noListGoesAfterOneThatWaitsForContinue() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.letIn(m.summary, try await m.waitingGrace()) } == .landed)
            let names = ["Henry", "Ada", "Ida", "Jens"]
            for name in names {
                let email = name.lowercased() + "@example.com"
                let person = try await Self.person(m, email, name + " Vale")
                let waiting = try #require(try await m.phone.sync.waitingToJoin(m.family.groupId).first { $0.userId == person.userId.lowercased() })
                #expect(try await FamilyManageTests.quickly { try await m.phone.sync.letIn(m.summary, waiting) } == .landed)
            }
            for name in names { _ = try m.server.replaceKeys(of: name.lowercased() + "@example.com", upgrading: true) }
            let grace = try m.server.replaceKeys(of: FamilyManageTests.graceEmail)
            let (_, phone) = try await Self.upgraded(m)
            defer { phone.done() }
            m.server.lock.withLock {
                m.server.manage.links[grace.userId.lowercased()] = nil
                m.server.manage.rosterCalls = []
                m.server.manage.asksGrants = true
                m.server.dueGrants = [["workspaceId": m.family.workspaceId, "userId": grace.userId.lowercased()]]
            }
            let done = try await Self.due(m, on: phone)
            #expect(done.said.isEmpty && !done.refused)
            #expect(await phone.sync.accountsChanged(m.family.groupId) == [grace.userId.lowercased()])
        }

        private static let two = [FamilyManageTests.graceEmail, "ada@example.com"]

        private static func graceAndAda(_ m: FamilyManageTests.Managed) async throws {
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.letIn(m.summary, try await m.waitingGrace()) } == .landed)
            let ada = try await Self.person(m, "ada@example.com", "Ada Vale")
            let waiting = try #require(try await m.phone.sync.waitingToJoin(m.family.groupId).first { $0.userId == ada.userId.lowercased() })
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.letIn(m.summary, waiting) } == .landed)
        }

        /* New keys of theirs no link leads to. */
        private static func startOver(_ m: FamilyManageTests.Managed, _ emails: [String]) throws -> [String] {
            let ids = try emails.map { try m.server.replaceKeys(of: $0).userId.lowercased() }
            m.server.lock.withLock {
                for id in ids { m.server.manage.links[id] = nil }
                m.server.manage.rosterCalls = []
            }
            return ids
        }

        /*
         * Grace is owed a folder's key, Ada none, and no link leads to either's new keys, while this account's own are linked:
         * Continue takes in both at once or neither, so both are offered it, and nothing is signed before. The same where the
         * new keys are more than one call brings folder keys for (`many`). Fails if only Grace is, or nobody and the same
         * call is tried at every check.
         */
        @Test(arguments: [true, false]) func everybodyWithoutALinkIsOfferedContinueAtOnce(_ many: Bool) async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            try await Self.graceAndAda(m)
            let ids = try Self.startOver(m, Self.two)
            let (_, phone) = try await Self.upgraded(m)
            defer { phone.done() }
            m.server.lock.withLock {
                m.server.manage.asksGrants = true
                m.server.dueGrants = [["workspaceId": m.family.workspaceId, "userId": ids[0]]]
            }
            if many { await phone.sync.bringing(0) }
            await #expect(throws: FamilyFailure.self) {
                try await FamilyManageTests.quickly { try await phone.sync.invite(m.summary, email: "ida@example.com", manages: true) }
            }
            #expect(await phone.sync.accountsChanged(m.family.groupId) == Set(ids))
            let done = try await Self.due(m, on: phone)
            #expect(done.said.isEmpty && !done.refused)
            #expect(await phone.sync.accountsChanged(m.family.groupId) == Set(ids))
            #expect(m.server.lock.withLock { m.server.manage.rosterCalls.isEmpty && m.server.manage.invites.isEmpty })
        }

        /*
         * Grace waits for Continue, owed a folder's key, when Ada starts over too: the next change finds her, and Continue is
         * offered for both. Fails if it goes by whom an earlier check found.
         */
        @Test func whoeverStartedOverSinceIsOfferedContinueToo() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            try await Self.graceAndAda(m)
            let grace = try Self.startOver(m, [Self.two[0]])
            m.server.lock.withLock {
                m.server.manage.asksGrants = true
                m.server.dueGrants = [["workspaceId": m.family.workspaceId, "userId": grace[0]]]
            }
            func make() async throws -> FolderEnd {
                try await FamilyManageTests.quickly { try await m.phone.sync.createFolder(m.summary, name: "New") }
            }
            #expect(try await make() == .refused(ManageWords.accountChanged("Grace")))
            #expect(await m.phone.sync.accountsChanged(m.family.groupId) == Set(grace))
            let ada = try Self.startOver(m, [Self.two[1]])
            #expect(try await make() == .refused(ManageWords.accountChanged(nil)))
            #expect(await m.phone.sync.accountsChanged(m.family.groupId) == Set(grace + ada))
            #expect(m.server.lock.withLock { m.server.manage.rosterCalls.isEmpty })
        }

        /* What is done while Grace and Ada wait for Continue, whom it meets, and what is so before it. */
        struct Waiting: Sendable, CustomTestStringConvertible {
            enum Act: Sendable { case folder, invite, removeGrace, removeAda, removeSam, check }
            let act: Act
            var owed = false
            var upgraded = false
            var manages = false
            var many = false
            /* Ada started over once a check had found Grace. */
            var since = false
            var testDescription: String { "\(act) owed \(owed) upgraded \(upgraded) manages \(manages) many \(many) since \(since)" }

            static let all: [Waiting] = [
                Waiting(act: .folder), Waiting(act: .folder, owed: true), Waiting(act: .invite, owed: true, upgraded: true),
                Waiting(act: .removeGrace), Waiting(act: .removeGrace, owed: true, manages: true), Waiting(act: .removeAda, owed: true, upgraded: true),
                Waiting(act: .removeSam, owed: true), Waiting(act: .removeSam, owed: true, upgraded: true), Waiting(act: .removeSam, upgraded: true, many: true),
                Waiting(act: .check), Waiting(act: .check, upgraded: true), Waiting(act: .check, owed: true, upgraded: true),
                Waiting(act: .check, owed: true, since: true), Waiting(act: .invite, owed: true, upgraded: true, since: true),
                Waiting(act: .removeSam, owed: true, upgraded: true, since: true),
            ]
        }

        /*
         * Continue takes in everybody it is for, or is refused. So whatever is done while Grace and Ada wait for it, and whichever
         * of them it met, both are offered it after, and pressing it for whoever is offered lands. Fails if one of them is left out.
         */
        @Test(arguments: Waiting.all) func continueLandsForWhoeverItIsOffered(_ at: Waiting) async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            try await Self.graceAndAda(m)
            let known = m.server.lock.withLock { m.server.manage.people }
            let ids = try Self.two.map { email in try #require(known[email]).person.userId.lowercased() }
            if at.manages {
                #expect(try await FamilyManageTests.quickly { try await m.phone.sync.changeRole(m.summary, userId: ids[0], first: "Grace", change: .grant) } == .landed)
            }
            _ = try Self.startOver(m, at.since ? [Self.two[0]] : Self.two)
            let phone = at.upgraded ? try await Self.upgraded(m).phone : m.phone
            defer { if at.upgraded { phone.done() } }
            if at.owed {
                m.server.lock.withLock {
                    m.server.manage.asksGrants = true
                    m.server.dueGrants = [["workspaceId": m.family.workspaceId, "userId": ids[0]]]
                }
            }
            if at.many { await phone.sync.bringing(0) }
            if at.since {
                #expect(try await Self.due(m, on: phone).said.isEmpty)
                #expect(await phone.sync.accountsChanged(m.family.groupId) == [ids[0]])
                _ = try Self.startOver(m, [Self.two[1]])
            }
            func remove(_ id: String) async throws {
                let member = try #require(try await Self.view(m, on: phone).members.first { $0.userId.lowercased() == id })
                let end = try await FamilyManageTests.quickly { try await phone.sync.removeMember(m.summary, member, first: "Them", demoteFirst: true) }
                guard case .failed(let words) = end else { return #expect(Bool(false), "\(end)") }
                #expect(words.contains("Press Continue first"))
                #expect(try phone.records.removals(userId: m.me, groupId: m.family.groupId).isEmpty)
            }
            switch at.act {
            case .folder:
                #expect(try await FamilyManageTests.quickly { try await phone.sync.createFolder(m.summary, name: "New") } == .refused(ManageWords.accountChanged(nil)))
            case .invite:
                await #expect(throws: FamilyFailure.self) {
                    try await FamilyManageTests.quickly { try await phone.sync.invite(m.summary, email: "ida@example.com", manages: true) }
                }
            case .removeGrace: try await remove(ids[0])
            case .removeAda: try await remove(ids[1])
            case .removeSam: try await remove(m.family.creator.userId.lowercased())
            case .check: #expect(try await Self.due(m, on: phone).said.isEmpty)
            }
            let offered = await phone.sync.accountsChanged(m.family.groupId)
            #expect(offered == Set(ids))
            let people = ids.indices.filter { offered.contains(ids[$0]) }.map { FamilyMemberRef(userId: ids[$0], email: Self.two[$0], name: "Them") }
            let end = try await FamilyManageTests.quickly { try await phone.sync.letBackIn(m.summary, people) }
            guard case .landed(_, left: []) = end else { return #expect(Bool(false), "\(end)") }
        }

        /*
         * A new folder's key goes to everybody in the family, under the keys the list names: with new ones no link leads to it
         * waits for Continue, which is offered for all of them, and with somebody's removal confirmed here for that. Fails if
         * it says that the keys aren't the listed ones, or anything is sent.
         */
        @Test func aNewFolderWaitsForContinue() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            try await Self.graceAndAda(m)
            let ids = try Self.startOver(m, Self.two)
            func make() async throws -> FolderEnd {
                try await FamilyManageTests.quickly { try await m.phone.sync.createFolder(m.summary, name: "New") }
            }
            #expect(try await make() == .refused(ManageWords.accountChanged(nil)))
            #expect(await m.phone.sync.accountsChanged(m.family.groupId) == Set(ids))
            let grace = try #require(try await Self.view(m).members.first { $0.userId.lowercased() == ids[0] })
            try m.phone.records.keepRemoval(userId: m.me, groupId: m.family.groupId, KeptRemoval(grace, first: "Grace", endsLapsed: [], demote: false))
            #expect(try await make() == .refused(ManageWords.earlierWaiting(m.summary.name)))
            #expect(m.server.lock.withLock { m.server.manage.rosterCalls.isEmpty })
        }

        /*
         * Grace manages the family, is owed a folder's key and has new ones: no list lands before one that takes those in, which
         * her own removal holds up. It ends with words, and goes through once the next check has listed them. Fails if it waits
         * for ever, or says nothing of Continue where only that takes them in.
         */
        @Test(arguments: [true, false]) func theRemovalOfSomebodyOwedAKeyEndsWithWords(_ linked: Bool) async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.letIn(m.summary, try await m.waitingGrace()) } == .landed)
            let id = m.grace.userId.lowercased()
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.changeRole(m.summary, userId: id, first: "Grace", change: .grant) } == .landed)
            let grace = try m.server.replaceKeys(of: FamilyManageTests.graceEmail, upgrading: linked)
            m.server.lock.withLock {
                if !linked { m.server.manage.links[id] = nil }
                m.server.manage.rosterCalls = []
                m.server.manage.asksGrants = true
                m.server.dueGrants = [["workspaceId": m.family.workspaceId, "userId": id]]
            }
            func remove() async throws -> RemovalEnd {
                let member = try #require(try await Self.view(m).members.first { $0.userId.lowercased() == id })
                return try await FamilyManageTests.quickly { try await m.phone.sync.removeMember(m.summary, member, first: "Grace", demoteFirst: true) }
            }
            #expect(try await remove() == .failed(linked ? RemovalWords.tryAgain : ManageWords.accountChanged("Grace")))
            #expect(try m.phone.records.removals(userId: m.me, groupId: m.family.groupId).isEmpty)
            #expect(m.server.lock.withLock { m.server.manage.rosterCalls }.isEmpty)
            _ = try await Self.due(m)
            guard linked else {
                #expect(await m.phone.sync.accountsChanged(m.family.groupId) == [id])
                #expect(try await remove() == .failed(ManageWords.accountChanged("Grace")))
                return
            }
            #expect(try Self.lists(m, id).last?.version == grace.keys.keyVersion)
            m.server.lock.withLock { m.server.dueGrants = [] }
            #expect(try await remove() == .removed)
        }

        /*
         * More people than a call has folder keys for: every folder is gathered for a new key, which the core gives them
         * (`new_folder_keys_for_too_many…`). Fails if the present ones are asked for, which the core refuses.
         */
        @Test(arguments: [true, false]) func foldersAreGatheredWhereACallCantBringTheirKeys(_ many: Bool) async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.letIn(m.summary, try await m.waitingGrace()) } == .landed)
            let grace = try m.server.replaceKeys(of: FamilyManageTests.graceEmail, upgrading: true)
            if many { await m.phone.sync.bringing(0) }
            let before = m.server.traffic.count
            #expect(try await Self.due(m).changed)
            #expect(m.server.traffic.dropFirst(before).contains { $0.url.hasSuffix("/root") } == many)
            #expect(try Self.lists(m, grace.userId).last?.version == grace.keys.keyVersion)
        }

        /*
         * Somebody who doesn't manage the family any more, whose keys the list doesn't name, while Grace, whose account changed,
         * is owed a folder's key: told the first of these. Fails if their phone tries to list their keys, or says to press Continue.
         */
        @Test func anInvitationByWhoNoLongerManagesSaysThat() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.letIn(m.summary, try await m.waitingGrace()) } == .landed)
            let grace = m.grace.userId.lowercased()
            _ = try m.server.replaceKeys(of: FamilyManageTests.graceEmail)
            m.server.lock.withLock {
                m.server.manage.links[grace] = nil
                m.server.dueGrants = [["workspaceId": m.family.workspaceId, "userId": grace]]
            }
            _ = try await Self.due(m)
            #expect(await m.phone.sync.accountsChanged(m.family.groupId) == [grace])
            _ = try m.server.replaceOwnKeys(upgrading: true)
            try m.server.creatorSetsRoles([m.me.lowercased(): []])
            m.server.lock.withLock { m.server.manage.rosterCalls = [] }
            await #expect { try await FamilyManageTests.quickly { try await m.phone.sync.invite(m.summary, email: "ada@example.com", manages: true) } } throws: {
                ($0 as? CoreError).map(FamilyWords.message)?.contains("manage") == true
            }
            #expect(m.server.lock.withLock { m.server.manage.rosterCalls.isEmpty && m.server.manage.invites.isEmpty })
        }

        private static func goesOnToAnEnd(_ m: FamilyManageTests.Managed, on phone: FamilyFixture.Phone, _ creator: FamilyMember) async throws {
            try phone.records.keepRemoval(userId: m.me, groupId: m.family.groupId, KeptRemoval(creator, first: "Sam", endsLapsed: [], demote: true))
            _ = try await FamilyManageTests.quickly { try await phone.sync.continueRemovals(m.family.groupId, names: [:]) }
            #expect(try phone.records.removals(userId: m.me, groupId: m.family.groupId).isEmpty)
        }

        /*
         * What a list still owes: whoever has new keys and is owed the key of a folder the call doesn't bring them, but for
         * one it replaces or deletes. Fails if deleting a folder waits for its own key, or somebody who can be given theirs
         * holds a change up.
         */
        @Test func whomAListKeepsWaiting() throws {
            let (grace, ada) = ("6f1c0a52-3f0b-4d3e-9a51-0c7a5f4b2d10", "0b9f7f0e-2a55-4a63-8c1e-51d2f6a7c3e4")
            let (trips, bills) = ("c2a1f8d4-7b36-4f9e-8d20-9e1b6c5a4f33", "d4b2c9e1-5a47-4c8f-9b31-8f2a7d6e5c44")
            let due = GroupDetail.Due(grants: [.init(workspaceId: trips, userId: grace), .init(workspaceId: bills, userId: ada)], markLeft: [], foldIn: [grace])
            func waits(_ route: ChainRoute, _ body: String) -> Set<String> {
                FamilySync.keepsWaiting(due, StagedCall(outboxId: "o", route: route, body: body, entry: "e", replaced: [], carries: []))
            }
            #expect(waits(.rosters, "{}") == [grace])
            #expect(waits(.rosters, #"{"grants":[{"workspaceId":"\#(bills)","granteeUserId":"\#(grace)"}]}"#) == [grace])
            #expect(waits(.rosters, #"{"grants":[{"workspaceId":"\#(trips)","granteeUserId":"\#(grace)"}]}"#).isEmpty)
            #expect(waits(.rosters, #"{"rotations":[{"workspaceId":"\#(trips)"}]}"#).isEmpty)
            #expect(waits(.rotation(workspaceId: trips), #"{"rotation":{"workspaceId":"\#(trips)"}}"#).isEmpty)
            #expect(waits(.delete(workspaceId: trips), "{}").isEmpty)
            #expect(waits(.delete(workspaceId: bills), "{}") == [grace])
        }

        /*
         * Another manager's list took in whoever was owed a key since that was read: this account's own keys still go on. Fails
         * if the call is dropped for somebody who isn't waiting any more.
         */
        @Test func onesOwnNewKeysGoOnWhereTheOwedOneIsListedByNow() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.letIn(m.summary, try await m.waitingGrace()) } == .landed)
            let grace = m.grace.userId.lowercased()
            let (own, phone) = try await Self.upgraded(m)
            defer { phone.done() }
            m.server.lock.withLock { m.server.manage.rosterCalls = [] }
            #expect(try await FamilyManageTests.quickly { try await phone.sync.listNewKeys(m.summary, [.init(people: [own.userId.lowercased(), grace], owed: [grace])]) } == nil)
            #expect(try Self.lists(m, own.userId).map(\.version) == [own.keys.keyVersion])
        }

        /*
         * An answer that leaves out who is owed a folder's key is none: no list is made from it. Fails if it is read as nobody,
         * and this account's keys go on a list alone that can't land.
         */
        @Test func nothingIsSignedWithoutWhoIsOwedAKey() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (_, phone) = try await Self.upgraded(m)
            defer { phone.done() }
            m.server.lock.withLock {
                m.server.manage.rosterCalls = []
                m.server.detailRow = { detail in
                    var due = detail["due"] as? [String: Any]
                    due?["grants"] = nil
                    detail["due"] = due
                }
            }
            await #expect(throws: (any Error).self) {
                try await FamilyManageTests.quickly { try await phone.sync.invite(m.summary, email: "ada@example.com", manages: true) }
            }
            #expect(m.server.lock.withLock { m.server.manage.rosterCalls }.isEmpty)
        }

        /*
         * The same again, where this account removes the creator: its keys go on the list with Grace's before their managing is
         * taken. Fails if the removal waits for ever behind a list that can't land.
         */
        @Test func whoeverIsOwedAKeyGoesOnTheListWithTheOneWhoRemoves() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.letIn(m.summary, try await m.waitingGrace()) } == .landed)
            let grace = try m.server.replaceKeys(of: FamilyManageTests.graceEmail, upgrading: true)
            let (own, phone) = try await Self.upgraded(m)
            defer { phone.done() }
            m.server.lock.withLock {
                m.server.manage.rosterCalls = []
                m.server.manage.asksGrants = true
                m.server.dueGrants = [["workspaceId": m.family.workspaceId, "userId": grace.userId.lowercased()]]
            }
            let creator = try #require(try await Self.view(m, on: phone).members.first { $0.userId.lowercased() == m.family.creator.userId.lowercased() })
            _ = try await FamilyManageTests.quickly { try await phone.sync.removeMember(m.summary, creator, first: "Sam", demoteFirst: true) }
            #expect(try Self.lists(m, own.userId).first?.version == own.keys.keyVersion)
            #expect(try Self.lists(m, grace.userId).first?.version == grace.keys.keyVersion)
            #expect(m.server.lock.withLock { m.server.dueGrants }.isEmpty, "that list never landed")
        }

        /*
         * Another change gets ahead of the list with this account's new keys: that list is made again, and then the change.
         * Fails if the change is made over the keys from before, which can't sign it any more.
         */
        @Test func newKeysOvertakenOnTheirWayAreListedBeforeTheChange() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (own, phone) = try await Self.upgraded(m)
            defer { phone.done() }
            let overtaken: @Sendable () -> (Int, Any)? = { (409, ["code": "stale", "message": "Another change to the family landed first."]) }
            m.server.lock.withLock { m.server.manage.rosterCalls = [] }
            Self.script(m, [overtaken])
            #expect(try await FamilyManageTests.quickly { try await phone.sync.changeSharing(m.summary, to: .everyone) } == .landed)
            let lists = try Self.lists(m, own.userId)
            #expect(lists.map(\.version) == Array(repeating: own.keys.keyVersion, count: 3))
            #expect(lists.map(\.sets) == [false, false, true])
        }

        /*
         * The server's answer leaves out which version the family's key has: it may have changed since this phone's sync, so no
         * change is signed with the one it holds, nor a larger one made. Fails if that is read as no change of it.
         */
        @Test func nothingIsSignedWithoutTheFamilyKeysVersion() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (own, phone) = try await Self.upgraded(m)
            defer { phone.done() }
            #expect(try await FamilyManageTests.quickly { try await phone.sync.listNewKeys(m.summary, [.init(people: [own.userId.lowercased()])]) } == nil)
            m.server.lock.withLock {
                m.server.manage.rosterCalls = []
                m.server.detailRow = { detail in
                    var head = detail["head"] as? [String: Any]
                    head?["groupKeyVersion"] = nil
                    detail["head"] = head
                }
            }
            #expect(try await FamilyManageTests.quickly { try await phone.sync.changeSharing(m.summary, to: .everyone) } != .landed)
            #expect(m.server.lock.withLock { m.server.manage.rosterCalls }.isEmpty)
            _ = try await Self.due(m, on: phone)
            #expect(m.server.lock.withLock { m.server.manage.keySuccessions }.isEmpty)
        }

        /*
         * This account's settings can't be read right before the family's key changes: none is made, whatever the sync before it
         * read. The next check makes it. Fails if a copy from before is enough to sign one.
         */
        @Test func theFamilyKeysOwnChangeReadsTheSettingsAfresh() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (own, phone) = try await Self.upgraded(m)
            defer { phone.done() }
            #expect(try await FamilyManageTests.quickly { try await phone.sync.listNewKeys(m.summary, [.init(people: [own.userId.lowercased()])]) } == nil)
            let server = m.server
            server.lock.withLock {
                server.manage.beforeAnswer = { method, path in
                    guard method == "GET", path.hasSuffix("/key-seal") else { return }
                    server.lock.withLock { server.manage.failSettingsReads = true }
                }
            }
            _ = try? await Self.due(m, on: phone)
            #expect(server.lock.withLock { server.manage.keySuccessions }.isEmpty)
            server.lock.withLock { (server.manage.beforeAnswer, server.manage.failSettingsReads) = (nil, false) }
            #expect(try await Self.due(m, on: phone).changed)
            #expect(server.lock.withLock { server.manage.standalone } == 1)
        }

        /*
         * The server refuses the family key's own change: nothing is said of it, and the next checks leave it a while. Fails if
         * every check makes another key and sends it.
         */
        @Test func aRefusedChangeOfTheFamilyKeyRests() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (own, phone) = try await Self.upgraded(m)
            defer { phone.done() }
            #expect(try await FamilyManageTests.quickly { try await phone.sync.listNewKeys(m.summary, [.init(people: [own.userId.lowercased()])]) } == nil)
            m.server.lock.withLock { m.server.manage.successionAnswer = (400, ["code": "invalid", "message": "The change was refused."]) }
            #expect(try await Self.due(m, on: phone) == FamilySync.DueDone(refused: true))
            let view = try await Self.view(m, on: phone)
            let detail = try await phone.sync.members(m.family.groupId)
            #expect(await phone.sync.hasDue(view, detail))
            #expect(await !phone.sync.dueNow(view, detail))
        }

        /*
         * This account upgraded on another device while this phone was open, which still holds the keys before: an invitation it
         * makes then goes under the new ones, on the list first. Fails if it is signed with the old ones, which the server refuses.
         */
        @Test func anInvitationFromAPhoneLeftOpenGoesUnderTheNewKeys() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            _ = try await Self.view(m)
            _ = try await m.phone.vault.allIdentities()
            let own = try m.server.replaceOwnKeys(upgrading: true)
            m.server.lock.withLock { m.server.manage.rosterCalls = [] }
            try await FamilyManageTests.quickly { try await m.phone.sync.invite(m.summary, email: "ada@example.com", manages: true) }
            #expect(try Self.lists(m, own.userId).map(\.version) == [own.keys.keyVersion])
            #expect(m.server.lock.withLock { m.server.manage.invites.count } == 1)
        }

        /*
         * The same, and another phone of theirs has put the new keys on the list by then: this one looks at the list again and
         * makes the invitation. Fails if it says the keys don't match until something else checks the family.
         */
        @Test func anInvitationLooksAgainWhereTheNewKeysAreListedAlready() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            _ = try await Self.view(m)
            _ = try await m.phone.vault.allIdentities()
            let (own, other) = try await Self.upgraded(m)
            defer { other.done() }
            #expect(try await FamilyManageTests.quickly { try await other.sync.listNewKeys(m.summary, [.init(people: [own.userId.lowercased()])]) } == nil)
            m.server.lock.withLock { m.server.manage.rosterCalls = [] }
            try await FamilyManageTests.quickly { try await m.phone.sync.invite(m.summary, email: "ada@example.com", manages: true) }
            #expect(m.server.lock.withLock { m.server.manage.invites.count } == 1)
            #expect(m.server.lock.withLock { m.server.manage.rosterCalls }.isEmpty)
        }

        /*
         * Henry's new keys go on the list before a change, and the server says that Grace left. The list that marks her left
         * gets no answer: it is kept, and the change waits behind it. Fails if the change is signed beside it.
         */
        @Test func aChangeWaitsBehindTheLeavingItsListOfNewKeysMet() async throws {
            let m = try await Self.left()
            defer { m.phone.done() }
            let (server, grace) = (m.server, m.grace.userId.lowercased())
            server.lock.withLock { server.dueMarkLeft = [] }
            _ = try await Self.person(m, "henry@example.com", "Henry Vale")
            let waiting = try #require(try await m.phone.sync.waitingToJoin(m.family.groupId).first { $0.name == "Henry Vale" })
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.letIn(m.summary, waiting) } == .landed)
            let henry = try server.replaceKeys(of: "henry@example.com", upgrading: true)
            server.lock.withLock {
                server.dueMarkLeft = [grace]
                server.manage.rosterCalls = []
            }
            Self.script(m, [{ nil }] + Array(repeating: Self.noAnswer, count: 20))
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.changeSharing(m.summary, to: .everyone) } != .landed)
            #expect(try m.kept.count == 1)
            #expect(try Self.lists(m, henry.userId).allSatisfy { !$0.sets })
            let last = try #require(m.server.lock.withLock { m.server.manage.rosterCalls.last })
            let wire = try #require((try JSONSerialization.jsonObject(with: last) as? [String: Any])?["roster"] as? [String: Any])
            let roster = try rosterParse(statement: try base64urlDecode(value: try #require(wire["statement"] as? String)))
            #expect(roster.members.filter { $0.status == .left }.map { $0.userId.lowercased() } == [grace])
        }

        /*
         * This phone opens the family's key for a change, and another manager's phone gives the family its larger one before the
         * next look: the new one is opened too. Fails if the page says that another manager needs to open the family.
         */
        @Test func aKeyChangedAfterItWasOpenedIsOpenedAgain() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (own, first) = try await Self.upgraded(m)
            defer { first.done() }
            let group = m.family.groupId
            #expect(try await FamilyManageTests.quickly { try await first.sync.listNewKeys(m.summary, [.init(people: [own.userId.lowercased()])]) } == nil)
            let made = try await Self.largerKey(m, on: first)
            let phone = try await m.family.phone(m.server, renewed: own)
            defer { phone.done() }
            let server = m.server
            server.lock.withLock {
                server.manage.beforeAnswer = { method, path in
                    guard method == "GET", path.hasSuffix("/key-seal") else { return }
                    server.lock.withLock {
                        server.manage.beforeAnswer = nil
                        server.onRosters = {
                            server.lock.withLock { server.onRosters = nil }
                            Self.lands(made, on: server, group)
                        }
                    }
                }
            }
            #expect(try await FamilyManageTests.quickly { try await phone.sync.changeSharing(m.summary, to: .everyone) } == .landed)
            #expect(server.lock.withLock { server.manage.standalone } == 1)
        }

        /* The family key's own change as `phone` would send it now, and that call landing at the server. */
        private static func largerKey(_ m: Managed, on phone: FamilyFixture.Phone) async throws -> String {
            let group = m.family.groupId
            _ = try await view(m, on: phone)
            let identities = try await phone.sync.fetchIdentities(group)
            guard case .opened = try await phone.sync.openGroupKey(group, identities: identities) else { throw FamilyFailure(message: "not opened") }
            let revision = m.server.lock.withLock { UInt64(m.server.revision) }
            return try #require(try await phone.sync.ledger.largerKeyBody(
                me: try await phone.vault.ownIdentities(), identity: try await phone.vault.currentIdentityEnvelope(), groupId: group,
                expectedRevision: revision, kems: FamilySync.kems(identities)))
        }
        private static func lands(_ made: String, on server: FamilyServer, _ group: String) {
            guard let sent = try? JSONSerialization.jsonObject(with: Data(made.utf8)) as? [String: Any] else { return }
            _ = server.manageRoute(URLRequest(url: URL(string: "https://hushos.test")!), method: "POST", path: "/api/groups/\(group)/key-successions",
                                   body: Data(made.utf8), sent: sent)
        }

        /*
         * Another phone of this account gives the family its larger key between this one's sync and the head it signs a change
         * for: no list says so, only the key's version. Fails if the change is signed with the key before, and refused.
         */
        @Test func aFamilyKeyChangedSinceTheSyncIsTakenBeforeAChange() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (own, phone) = try await Self.upgraded(m)
            defer { phone.done() }
            let group = m.family.groupId
            #expect(try await FamilyManageTests.quickly { try await phone.sync.listNewKeys(m.summary, [.init(people: [own.userId.lowercased()])]) } == nil)
            let other = try await m.family.phone(m.server, renewed: own)
            defer { other.done() }
            let made = try await Self.largerKey(m, on: other)
            let server = m.server
            let looked = server.lock.withLock { server.details }
            server.lock.withLock {
                server.manage.rosterCalls = []
                server.beforeDetail = { at in if at == looked + 1 { Self.lands(made, on: server, group) } }
            }
            #expect(try await FamilyManageTests.quickly { try await phone.sync.changeSharing(m.summary, to: .everyone) } == .landed)
            #expect(server.lock.withLock { server.manage.standalone } == 1)
            #expect(server.lock.withLock { server.manage.rosterCalls.count } == 1)
        }

        /*
         * The server's answer leaves out whose keys are other ones, or everything due: a change waits for a whole one, with
         * nothing sent, and whom Continue is for stays remembered. Fails if that is read as nobody's keys being new.
         */
        @Test(arguments: [true, false])
        func aChangeWaitsForAWholeAnswerOfWhatIsDue(everything: Bool) async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.letIn(m.summary, try await m.waitingGrace()) } == .landed)
            let grace = try m.server.replaceKeys(of: FamilyManageTests.graceEmail).userId.lowercased()
            m.server.lock.withLock { m.server.manage.links = [:] }
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.changeSharing(m.summary, to: .everyone) } == .landed)
            #expect(await m.phone.sync.accountsChanged(m.family.groupId) == [grace])
            m.server.lock.withLock {
                m.server.manage.rosterCalls = []
                m.server.detailRow = { detail in
                    var due = detail["due"] as? [String: Any]
                    due?["foldIn"] = nil
                    detail["due"] = everything ? nil : due
                }
            }
            await #expect { try await FamilyManageTests.quickly { try await m.phone.sync.changeSharing(m.summary, to: .managers) } } throws: {
                ($0 as? GroupsAPIError)?.status == 0
            }
            #expect(m.server.lock.withLock { m.server.manage.rosterCalls }.isEmpty)
            #expect(await m.phone.sync.accountsChanged(m.family.groupId) == [grace])
            m.server.lock.withLock { m.server.detailRow = nil }
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.changeSharing(m.summary, to: .managers) } == .landed)
        }

        /*
         * Six people's new keys, this account's last on the server's list: five a call, its own in the first. Fails if they go
         * in one call, whose folder keys wouldn't fit, or if its own wait for a call it can't sign without them.
         */
        @Test func onesOwnNewKeysGoInTheFirstCall() {
            let others = (1...5).map { "00000000-0000-4000-8000-00000000000\($0)" }
            let me = "00000000-0000-4000-8000-000000000009"
            #expect(FamilySync.newKeysCalls(others + [me], me: me) == [[me] + others.prefix(4), [others[4]]])
            // Whoever is owed a folder's key goes with it, however many: a list without one of them lands nowhere.
            #expect(FamilySync.newKeysCalls(others + [me], owed: [others[4]], me: me) == [[me, others[4]] + others.prefix(3), [others[3]]])
            #expect(FamilySync.newKeysCalls(others + [me], owed: Set(others), me: me) == [[me] + others])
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

private extension FamilySync {
    func bringing(_ grants: Int) { grantsPerCall = grants }
}
