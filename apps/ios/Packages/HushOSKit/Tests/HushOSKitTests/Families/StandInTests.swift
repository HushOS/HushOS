import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/* Naming a family's stand-in (docs/groups-design.md 3.7). Android's twin is StandInTest. */
extension OnFakeDrive {
    @Suite struct StandInTests {
        typealias Managed = FamilyManageTests.Managed

        /* The phone's account manages the family, and Grace is in it with no roles. */
        static func withGrace() async throws -> Managed {
            let m = try await FamilyManageTests.managed()
            let person = try await m.waitingGrace()
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.letIn(m.summary, person) } == .landed)
            return m
        }

        static func change(_ m: Managed, _ change: StandInChange) async throws -> RoleEnd {
            try await FamilyManageTests.quickly { try await m.phone.sync.changeStandIn(m.summary, change, names: [m.grace.userId.lowercased(): "Grace"]) }
        }

        static func named(_ m: Managed) async throws -> String? {
            guard case .accepted(let view) = await m.phone.sync.sync(m.summary) else { throw FamilyFailure(message: "not accepted") }
            return view.standIn?.lowercased()
        }

        static func sent(_ m: Managed) -> Int { m.server.lock.withLock { m.server.manage.rosterCalls.count } }

        /* Named and let go of: each one list on route 7 that every device reads so, and nothing for what is so already. */
        @Test func namedAndLetGo() async throws {
            let m = try await Self.withGrace()
            defer { m.phone.done() }
            let grace = m.grace.userId
            #expect(try await Self.change(m, .name(grace, replaces: nil)) == .landed)
            #expect(try await Self.named(m) == grace.lowercased())
            #expect(try m.server.lock.withLock { try m.server.creatorChain().policies().standIn } == grace.lowercased())
            #expect(try await Self.change(m, .name(grace, replaces: nil)) == .landed)
            #expect(Self.sent(m) == 1)
            #expect(try await Self.change(m, .stop(grace)) == .landed)
            #expect(try await Self.named(m) == nil)
            #expect(try await Self.change(m, .stop(grace)) == .landed)
            #expect(Self.sent(m) == 2)
            #expect(try m.kept.isEmpty)
        }

        /* Another manager's change lands while this one is on its way, and Grace manages by then: nobody is named. */
        @Test func whoManagesByNowIsntNamed() async throws {
            let m = try await Self.withGrace()
            defer { m.phone.done() }
            let grace = m.grace.userId.lowercased()
            m.server.lock.withLock {
                m.server.manage.rosterAnswers = [{ try? m.server.creatorSetsRoles([grace: [.members]]); return nil }]
            }
            #expect(try await Self.change(m, .name(grace, replaces: nil)) == .refused(StandInWords.manages("Grace")))
            #expect(Self.sent(m) == 1)
            #expect(try await Self.named(m) == nil)
            #expect(try m.kept.isEmpty)
        }

        /* A server from before the switch refuses it: said as that, and nothing kept to send again. */
        @Test func aServerThatTakesNoneSaysSo() async throws {
            let m = try await Self.withGrace()
            defer { m.phone.done() }
            m.server.lock.withLock { m.server.manage.rosterAnswers = [{ (400, ["code": "invalid", "message": "No.", "data": ["reason": "stand-in"]]) }] }
            #expect(try await Self.change(m, .name(m.grace.userId, replaces: nil)) == .refused(StandInWords.notOffered))
            #expect(try m.kept.isEmpty)
        }
    }
}

/* What is signed over the list just synced, whatever the page showed. */
@Suite struct StandInPoliciesTests {
    let sam = "1b427e6e-a934-4366-aea3-b09f70984781"
    let ana = "2c427e6e-a934-4366-aea3-b09f70984781"
    let pat = "3d427e6e-a934-4366-aea3-b09f70984781"

    func asked(_ change: StandInChange, named: String?) throws -> [String: String]? {
        var view = FamilyView(groupId: "g", rosterVersion: 2, rosterDigest: "r2", groupKeyVersion: 1,
                              members: [sam, ana].map { FamilyMember(userId: $0, roles: [], commitment: $0) },
                              areas: [], recordReset: false, ownEntryWrong: false, ownEntryBehind: false, foreign: [])
        view.standIn = named
        return try FamilySync.standInPolicies(view, change, names: [sam: "Sam", ana: "Ana", pat: "Pat"])
    }

    func refusal(_ change: StandInChange, named: String?) -> String? {
        do { _ = try asked(change, named: named); return nil } catch { return (error as? StageRefused)?.words }
    }

    @Test func onlyWhomTheQuestionNamedIsReplaced() throws {
        #expect(try asked(.name(sam.uppercased(), replaces: nil), named: nil) == ["standIn": sam])
        #expect(try asked(.name(sam, replaces: ana.uppercased()), named: ana) == ["standIn": sam])
        // Ana was named since: the question spoke of nobody, or of Pat.
        #expect(refusal(.name(sam, replaces: nil), named: ana) == StandInWords.another("Ana"))
        #expect(refusal(.name(sam, replaces: pat), named: ana) == StandInWords.another("Ana"))
    }

    @Test func endingItLeavesSomebodyNamedSince() throws {
        #expect(try asked(.stop(sam), named: sam) == ["standIn": "none"])
        #expect(try asked(.stop(sam), named: ana) == nil)
    }

    @Test func whoLeftIsntNamed() {
        #expect(refusal(.name(pat, replaces: nil), named: nil) == StandInWords.gone("Pat"))
    }

    /* Offered only where the server says so: an older one leaves it out. */
    @Test func offeredWhereTheServerSaysSo() throws {
        func on(_ json: String) throws -> Bool { try JSONDecoder().decode(ServerCapabilities.self, from: Data(json.utf8)).identityV3 == true }
        #expect(try on(#"{"addLinks":true,"identityV3":true}"#))
        #expect(try !on(#"{"addLinks":true}"#))
    }
}
