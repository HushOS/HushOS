import Foundation
import HushOSCore
import os
import Testing
@testable import HushOSKit

/* The stand-in asking and taking over (docs/groups-design.md 3.7), by somebody who doesn't manage the family. Android's twin is FamilyTakeoverTest. */
extension OnFakeDrive {
    @Suite struct TakingOverTests {
        typealias Managed = FamilyManageTests.Managed

        /* The creator alone manages the family, with the phone's account, its stand-in, and Grace in it. */
        static func standingIn() async throws -> Managed {
            let family = try await onLargeStack { try FamilyFixture() }
            let grace = try await onLargeStack { try FamilyPerson() }
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            try server.creatorLetsIn(grace, email: FamilyManageTests.graceEmail, name: "Grace Holm")
            try server.creatorNamesStandIn(family.member.userId)
            return Managed(family: family, server: server, phone: try await family.phone(server), grace: grace)
        }

        static func takeOver(_ m: Managed) async throws -> RoleEnd {
            try await FamilyManageTests.quickly { try await m.phone.sync.takeOver(m.summary) }
        }
        static func resume(_ m: Managed, _ phone: FamilyFixture.Phone? = nil) async throws -> CallEnd? {
            try await FamilyManageTests.quickly { try await (phone ?? m.phone).sync.resumeTakeover(m.summary) }
        }
        static func manages(_ m: Managed, _ phone: FamilyFixture.Phone? = nil) async throws -> Bool {
            guard case .accepted(let view) = await (phone ?? m.phone).sync.sync(m.summary) else { throw FamilyFailure(message: "not accepted") }
            return view.members.contains { $0.userId.lowercased() == m.me.lowercased() && $0.roles.contains("members") }
        }
        static func sent(_ m: Managed) -> [Data] { m.server.lock.withLock { m.server.manage.takeoverCalls } }
        static func sealedTo(_ body: Data) throws -> Set<String> {
            let json = try #require(try JSONSerialization.jsonObject(with: body) as? [String: Any])
            return Set(try #require(json["seals"] as? [[String: Any]]).compactMap { ($0["holderUserId"] as? String)?.lowercased() })
        }
        static func answers(_ m: Managed, _ answers: [@Sendable () -> (Int, Any)?]) { m.server.lock.withLock { m.server.manage.takeoverAnswers = answers } }
        /* 29 January wherever the test runs. */
        static let noon = Calendar.current.date(from: DateComponents(year: 2027, month: 1, day: 29, hour: 12))!.ISO8601Format()
        static let down: [@Sendable () -> (Int, Any)?] = Array(repeating: { (503, ["code": "unavailable", "message": "No."]) }, count: 12)

        /* Landed: every device of the family reads this account as managing it beside the creator, and both hold its new key. */
        @Test func takenOver() async throws {
            let m = try await Self.standingIn()
            defer { m.phone.done() }
            #expect(try await Self.takeOver(m) == .landed)
            #expect(try await Self.manages(m))
            let sent = Self.sent(m)
            #expect(sent.count == 1)
            #expect(try Self.sealedTo(sent[0]) == [m.me.lowercased(), m.family.creator.userId.lowercased()])
            #expect(try m.server.lock.withLock { try m.server.creatorChain().roster().members.first { $0.userId == m.me.lowercased() }?.roles } == [.members])
            #expect(try m.kept.isEmpty)
            // Pressed once more on a page from before: it is so already, and nothing goes out.
            #expect(try await Self.takeOver(m) == .landed)
            #expect(Self.sent(m).count == 1)
        }

        /*
         * No answer, and the app was closed: the next opening sends the very same call, though this account manages nothing, says
         * so, and after it the phone knows that it manages.
         */
        @Test func aKeptOneIsSentAgainForSomebodyWhoDoesntManage() async throws {
            let m = try await Self.standingIn()
            defer { m.phone.done() }
            m.server.lock.withLock { m.server.manage.loseTakeoverAnswers = .max }
            guard case .pending = try await Self.takeOver(m) else { Issue.record("not kept"); return }
            #expect(try m.kept.count == 1)
            m.server.lock.withLock { m.server.manage.loseTakeoverAnswers = 0 }
            let before = Self.sent(m)
            let next = try await m.family.phone(m.server, records: m.phone.records, guards: m.phone.guards)
            #expect(try await Self.resume(m, next) == .landed)
            #expect(Self.sent(m).allSatisfy { $0 == before[0] })
            #expect(try await Self.manages(m, next))
            #expect(try m.kept.isEmpty)
            let ends = try await next.sync.keptEnds()
            #expect(ends.map(\.cleared) == [TakeoverWords.landed("Lindqvist family")])
            #expect(try await Self.resume(m, next) == nil)
        }

        /* It had landed long ago, and this account was stopped from managing since. Fails if it is told that they manage the family now. */
        @Test func aKeptOneThatLandedIsNoWordOfWhoManagesNow() async throws {
            let m = try await Self.standingIn()
            defer { m.phone.done() }
            m.server.lock.withLock { m.server.manage.loseTakeoverAnswers = .max }
            guard case .pending = try await Self.takeOver(m) else { Issue.record("not kept"); return }
            let me = m.me.lowercased()
            m.server.lock.withLock {
                m.server.manage.loseTakeoverAnswers = 0
                m.server.detailRow = { detail in
                    detail["members"] = (detail["members"] as? [[String: Any]])?.map { ($0["userId"] as? String)?.lowercased() == me ? $0.merging(["roles": [String]()]) { $1 } : $0 }
                }
            }
            #expect(try await Self.resume(m) == .landed)
            #expect(try m.kept.isEmpty)
            #expect(try await m.phone.sync.keptEnds().isEmpty)
        }

        /* It had landed, and this account is out of the family since. Fails if the phone keeps anything of it. */
        @Test func aKeptOneThatLandedLetsGoOfAFamilyTheyAreOutOf() async throws {
            let m = try await Self.standingIn()
            defer { m.phone.done() }
            m.server.lock.withLock { m.server.manage.loseTakeoverAnswers = .max }
            guard case .pending = try await Self.takeOver(m) else { Issue.record("not kept"); return }
            m.server.lock.withLock {
                m.server.manage.loseTakeoverAnswers = 0
                m.server.detailNotMember = true
            }
            #expect(try await Self.resume(m) == .wiped)
            #expect(try m.kept.isEmpty)
            #expect(try await m.phone.sync.keptEnds().isEmpty)
        }

        /* Never heard by the server at all: the same, and it lands then. */
        @Test func aKeptOneThatNeverArrivedLandsLater() async throws {
            let m = try await Self.standingIn()
            defer { m.phone.done() }
            Self.answers(m, Self.down)
            guard case .pending = try await Self.takeOver(m) else { Issue.record("not kept"); return }
            #expect(try await !Self.manages(m))
            Self.answers(m, [])
            #expect(try await Self.resume(m) == .landed)
            #expect(try await Self.manages(m))
        }

        /* A manager came back in the meantime: it is let go of with the first refusal, and never goes out again. */
        @Test func aKeptOneRefusedIsLetGoOf() async throws {
            let m = try await Self.standingIn()
            defer { m.phone.done() }
            Self.answers(m, Self.down)
            _ = try await Self.takeOver(m)
            Self.answers(m, [{ (409, ["code": "takeover-not-due", "message": "No.", "data": ["readyAt": NSNull()]]) }])
            #expect(try await Self.resume(m) == .refused(TakeoverWords.ended))
            #expect(try m.kept.isEmpty)
            #expect(try await !Self.manages(m))
            // Pressed with one kept, its own refusal is the answer: nothing new is signed after it.
            Self.answers(m, Self.down)
            _ = try await Self.takeOver(m)
            let sent = Self.sent(m).count
            Self.answers(m, [{ (409, ["code": "takeover-not-due", "message": "No.", "data": ["readyAt": Self.noon]]) }])
            #expect(try await Self.takeOver(m) == .refused(TakeoverWords.from("29 January")))
            #expect(Self.sent(m).count == sent + 1)
        }

        /* Somebody else is named as it is on its way: this page's button was older than the list, and nothing more is signed. */
        @Test func whoWasReplacedTakesNothingOver() async throws {
            let m = try await Self.standingIn()
            defer { m.phone.done() }
            let grace = m.grace.userId
            Self.answers(m, [{ try? m.server.creatorNamesStandIn(grace); return nil }])
            #expect(try await Self.takeOver(m) == .refused(TakeoverWords.notStandIn))
            #expect(try await Self.takeOver(m) == .refused(TakeoverWords.notStandIn))
            #expect(Self.sent(m).count == 1)
            #expect(try await !Self.manages(m))
        }

        /* Another change of the family first: made again over it. */
        @Test func madeAgainOverAnotherChange() async throws {
            let m = try await Self.standingIn()
            defer { m.phone.done() }
            Self.answers(m, [{ try? m.server.creatorSetsSharing(.everyone); return nil }])
            #expect(try await Self.takeOver(m) == .landed)
            #expect(Self.sent(m).count == 2)
            #expect(try await Self.manages(m))
        }

        /* The creator leaves as it is on its way: read again, and the family's new key isn't sealed to them any more. */
        @Test func whoLeftGetsNoKey() async throws {
            let m = try await Self.standingIn()
            defer { m.phone.done() }
            let creator = m.family.creator.userId.lowercased()
            Self.answers(m, [{
                m.server.lock.withLock { _ = m.server.departed.insert(creator) }
                return (409, ["code": "members-changed", "message": "No.", "data": ["reason": "takeover-seals"]])
            }])
            #expect(try await Self.takeOver(m) == .landed)
            let sent = Self.sent(m)
            #expect(try sent.map(Self.sealedTo) == [[m.me.lowercased(), creator], [m.me.lowercased()]])
            #expect(try await Self.manages(m))
        }

        /* This account replaced its keys since the list was made: signed with the ones it names, and the new ones go on it. */
        @Test func withKeysReplacedSince() async throws {
            let m = try await Self.standingIn()
            defer { m.phone.done() }
            let renewed = try m.server.replaceOwnKeys()
            #expect(try await Self.takeOver(m) == .landed)
            #expect(try await Self.manages(m))
            #expect(try m.server.lock.withLock { try m.server.creatorChain().roster().members.first { $0.userId == m.me.lowercased() }?.keyVersion } == renewed.keys.keyVersion)
        }

        /* Asked: it runs. Refused: why, and from when. */
        @Test func asked() async throws {
            let day = try #require(parseDate(Self.noon))
            #expect(TakeoverWords.when(day, past: false) == "Can take over from 29 January" && TakeoverWords.when(day, past: true) == "Can take over now")
            let m = try await Self.standingIn()
            defer { m.phone.done() }
            #expect(try await m.phone.sync.askTakeover(m.summary) == nil)
            #expect(m.server.lock.withLock { m.server.manage.asked } == m.me.lowercased())
            func refused(_ code: String, _ data: [String: Any] = [:], status: Int = 409) async throws -> String? {
                m.server.lock.withLock { m.server.manage.askAnswer = (status, ["code": code, "message": "No.", "data": data]) }
                return try await m.phone.sync.askTakeover(m.summary)
            }
            #expect(try await refused("takeover-wait", ["readyAt": Self.noon]) == "Someone asked recently. You can ask from 29 January.")
            #expect(try await refused("held") == "A manager paused your changes for now.")
            #expect(try await refused("forbidden") == "You’re not the stand-in any more.")
            #expect(try await refused("unsupported") == "This server doesn’t offer this yet.")
            #expect(try await refused("unavailable", status: 503) == "Couldn’t ask. Something went wrong. Try again in a moment.")
        }

        /*
         * The server says that they aren't in the family, and while that answer is on its way the phone checks the family again.
         * Fails if the answer from before ends a family that was accepted after it: what waits to be sent into it would go.
         */
        @Test func askedByWhoIsOutEndsNothingCheckedSince() async throws {
            let m = try await Self.standingIn()
            defer { m.phone.done() }
            guard case .accepted = await m.phone.sync.sync(m.summary) else { Issue.record("not accepted"); return }
            let (server, sync, summary) = (m.server, m.phone.sync, m.summary)
            let checked = OSAllocatedUnfairLock<Task<Bool, Never>?>(initialState: nil)
            server.lock.withLock {
                server.manage.askAnswer = (404, ["code": "not-member", "message": "No."])
                server.manage.beforeAnswer = { method, path in
                    guard method == "POST", path.hasSuffix("/takeover") else { return }
                    let over = DispatchSemaphore(value: 0)
                    let check = Task { () -> Bool in
                        defer { over.signal() }
                        if case .accepted = await sync.sync(summary) { return true }
                        return false
                    }
                    checked.withLock { $0 = check }
                    _ = over.wait(timeout: .now() + 2)
                }
            }
            #expect(try await sync.askTakeover(summary) != nil)
            let accepted = try #require(await checked.withLock { $0 }?.value)
            #expect(sync.lastCheckAccepted(summary.id) == accepted)
        }
    }
}
