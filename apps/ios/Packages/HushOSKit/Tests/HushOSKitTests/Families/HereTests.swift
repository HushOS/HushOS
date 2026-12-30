import Foundation
import Testing
@testable import HushOSKit

/* Who stops a take-over by opening HushOS, and when nobody does (Here.swift, NewestList.swift). */
@MainActor
@Suite struct HereTests {
    nonisolated static let maya = "6c1f0a3e-2b4d-4c5e-9f60-718293a4b5c6"
    nonisolated static let ana = "9f4a3d61-5e70-4f81-a293-a4b5c6d7e8f9"
    nonisolated static let sam = "8e3f2c50-4d6f-4e70-9182-93a4b5c6d7e8"
    nonisolated static let walker = "7d2e1b4f-3c5e-4d6f-8071-8293a4b5c6d7"

    /* The session's families, with an answer to every question held by the test. */
    actor Families: HereFamilies {
        nonisolated let userId: String
        private var lists = NewestList()
        private var keys: OwnKeys
        private var answers = true
        private(set) var stops: [String] = []
        private var whileAsked: (@Sendable () async -> Void)?

        init(userId: String = HereTests.maya, keys: OwnKeys = .held) { self.userId = userId; self.keys = keys }

        var newestList: NewestList.List? { lists.list }
        func ownKeys(_ groupId: String) async -> OwnKeys {
            await whileAsked?()
            return keys
        }
        func stopTakeover(_ groupId: String) async throws -> Bool {
            stops.append(groupId)
            if !answers { throw GroupsAPIError(status: 0, code: nil, message: "") }
            lists.outdate()
            return true
        }

        func list(_ takeover: String?, roles: [String] = ["members"], askedAt: ContinuousClock.Instant) {
            let ask = lists.asks(at: askedAt)
            _ = lists.came([HereTests.family(takeover, roles: roles)], to: ask)
        }
        func outdateLists() { lists.outdate() }
        func set(keys: OwnKeys) { self.keys = keys }
        func set(answers: Bool) { self.answers = answers }
        func whileAsked(_ run: @escaping @Sendable () async -> Void) { whileAsked = run }
    }

    @MainActor final class Phone {
        var present = true
        var time = ContinuousClock.now
        var stopped: [String] = []
        lazy var here = Here(present: { [unowned self] in present }, now: { [unowned self] in MainActor.assumeIsolated { time } })

        func open(_ families: Families) {
            here.follow(families, lost: { _ in }) { self.stopped.append($0) }
        }
        func look() async {
            here.look()
            await here.settled()
        }
    }

    nonisolated static func family(_ takeover: String?, roles: [String]) -> GroupSummary {
        GroupSummary(id: walker, kind: "family", name: "Walker", roles: roles, state: "active", rosterVersion: 3, groupKeyVersion: 1,
                     takeover: takeover.map { FamilyTakeover(userId: $0, readyAt: "2027-01-27T14:05:00.000Z") })
    }

    @Test func aPersonWhoOpensTheAppStopsItOnceAndABackgroundReadNever() async {
        let phone = Phone(), families = Families()
        phone.open(families)
        await families.list(Self.sam, askedAt: phone.time)
        await phone.look()
        #expect(await families.stops.isEmpty, "a list that came by itself said somebody is here")
        phone.here.opened(as: Self.maya)
        await phone.look()
        await families.list(Self.sam, askedAt: phone.time)
        await phone.look()
        #expect(await families.stops == [Self.walker])
        #expect(phone.stopped == [Self.walker])
    }

    @Test func nobodyIsHereOnceTheAppWasLeftLockedOrTheTenMinutesAreOver() async {
        for end in ["left", "over", "locked meanwhile", "another account"] {
            let phone = Phone(), families = Families()
            phone.here.opened(as: end == "another account" ? Self.sam : Self.maya)
            phone.open(families)
            switch end {
            case "left": phone.here.ended()
            case "over": phone.time += .seconds(601)
            case "locked meanwhile": await families.whileAsked { await MainActor.run { phone.present = false } }
            default: break
            }
            await families.list(Self.sam, askedAt: phone.time)
            await phone.look()
            #expect(await families.stops.isEmpty, "\(end)")
        }
    }

    @Test func aStopThatFailedOrCouldntBeJudgedIsOwedAndGoesAgain() async {
        let phone = Phone(), families = Families(keys: .unknown)
        phone.open(families)
        phone.here.opened(as: Self.maya)
        await families.list(Self.sam, askedAt: phone.time)
        await phone.look()
        #expect(await families.stops.isEmpty)
        await families.set(keys: .held)
        await families.set(answers: false)
        await phone.look()
        #expect(await families.stops.count == 1)
        #expect(phone.stopped.isEmpty, "a stop nobody answered was taken for done")
        await families.set(answers: true)
        await phone.look()
        #expect(await families.stops.count == 2)
        #expect(phone.stopped == [Self.walker])
    }

    @Test func whoCantSignTheirOwnAndWhoDoesntManageStopNothing() async {
        for (keys, takeover, roles) in [(OwnKeys.none, Self.sam, ["members"]), (.held, Self.maya, ["members"]), (.held, Self.sam, [])] {
            let phone = Phone(), families = Families(keys: keys)
            phone.open(families)
            phone.here.opened(as: Self.maya)
            await families.list(takeover, roles: roles, askedAt: phone.time)
            await phone.look()
            #expect(await families.stops.isEmpty)
        }
    }

    /* An act noted for the account signed in since, while the last one's families are still attached, is that one's alone. */
    @Test func anActIsNeverSaidThroughAnotherAccountsFamilies() async {
        let phone = Phone(), last = Families(userId: Self.maya), now = Families(userId: Self.ana)
        phone.open(last)
        await last.list(Self.sam, askedAt: phone.time)
        phone.here.opened(as: Self.ana)
        await phone.look()
        #expect(await last.stops.isEmpty)
        await now.list(Self.sam, askedAt: phone.time)
        phone.open(now)
        await phone.look()
        #expect(await now.stops == [Self.walker])
    }

    /* One asked for after this person was here is not theirs to stop. A list from before they came says nothing of one since. */
    @Test func anOpeningIsAboutTheTakeOversOfTheFirstListAskedForSince() async {
        for (age, stops) in [(Duration.zero, 0), (.milliseconds(1), 1)] {
            let phone = Phone(), families = Families()
            phone.open(families)
            await families.list(nil, askedAt: phone.time - age)
            phone.here.opened(as: Self.maya)
            await phone.look()
            phone.time += .seconds(60)
            await families.list(Self.sam, askedAt: phone.time)
            await phone.look()
            #expect(await families.stops.count == stops, "\(age)")
        }
    }

    @Test func aListAskedForEarlierOrBeforeAStopSaysNothing() {
        var lists = NewestList()
        func came(_ takeover: String?, to ask: NewestList.Ask) -> Bool { lists.came([Self.family(takeover, roles: [])], to: ask) }
        let (first, second) = (lists.asks(at: .now), lists.asks(at: .now))
        #expect(came(nil, to: second))
        #expect(!came(Self.sam, to: first))
        #expect(lists.list?.groups.first?.takeover == nil)
        let late = lists.asks(at: .now)
        lists.outdate()
        #expect(lists.list == nil)
        #expect(!came(Self.sam, to: late))
        #expect(came(nil, to: lists.asks(at: .now)))
    }
}
