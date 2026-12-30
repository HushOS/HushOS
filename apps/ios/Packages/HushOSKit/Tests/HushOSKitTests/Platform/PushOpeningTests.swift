import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * What a tapped "waiting to join" notice opens: the event as the server writes it, read by the
 * core, written into the notice's userInfo and read back on the tap, then whose Let them in that
 * opens on the family page. Each test fails on a tap that opens Let them in for the wrong person,
 * or for someone who isn't a manager's to let in, or that loses the family on the way.
 */
@Suite struct PushOpeningTests {
    static let id = "0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b"
    static let family = "0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a"
    static let sam = "0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c"
    static let ada = "0d0d0d0d-0d0d-4d0d-8d0d-0d0d0d0d0d0d"

    /* The server's event of `kind` with `data`, read as the extension and the catch-up read it, and the opening its notice is written with. */
    static func opening(_ kind: String, _ data: String) throws -> PushOpening {
        let json = #"{"notification":{"id":"\#(id)","kind":"\#(kind)","createdAt":"2026-12-01T10:00:00.000Z","data":\#(data)}}"#
        let event = try pushEventRead(json: json, expectedId: id)
        return PushOpening(pushNotice(event: event, checkedSender: nil), event: event)
    }

    /* Written into a notice's userInfo, then read back as a tap hands it over (through [AnyHashable: Any]). */
    static func tapped(_ opening: PushOpening) -> PushOpening {
        let info: [AnyHashable: Any] = opening.userInfo.reduce(into: [:]) { $0[$1.key] = $1.value }
        return PushOpening(userInfo: info)
    }

    /*
     * Fails if the family or the person waiting is lost between the event and the tap (a tap that
     * opens the oldest waiting instead of the one named), or an event from before it named anyone
     * names somebody.
     */
    @Test func aWaitingNoticeCarriesItsFamilyAndWhoWaitsToTheTap() throws {
        let named = try Self.opening("family-waiting", #"{"groupId":"\#(Self.family)","waitingUserId":"\#(Self.sam)"}"#)
        #expect(named == .letIn(groupId: Self.family, waiting: Self.sam))
        #expect(Self.tapped(named) == .letIn(groupId: Self.family, waiting: Self.sam))
        let older = try Self.opening("family-waiting", #"{"groupId":"\#(Self.family)"}"#)
        #expect(Self.tapped(older) == .letIn(groupId: Self.family, waiting: nil))
    }

    /*
     * An invitation to join is the invitee's: it never opens a family page's Let them in. A tap
     * whose userInfo names no family, or ids that aren't ids, opens no Let them in. Fails if a
     * malformed or foreign userInfo reaches a family page.
     */
    @Test func onlyAWaitingNoticeOpensLetThemIn() throws {
        let invited = try Self.opening("family-invitation", #"{"groupId":"\#(Self.family)"}"#)
        #expect(Self.tapped(invited) == .families)
        #expect(PushOpening(userInfo: ["push": "families", "group": "../etc"]) == .families)
        #expect(PushOpening(userInfo: ["push": "families", "group": Self.family.uppercased()]) == .families)
        #expect(PushOpening(userInfo: ["push": "families", "group": Self.family, "waiting": "Sam"]) == .letIn(groupId: Self.family, waiting: nil))
        #expect(PushOpening(userInfo: ["push": "devices"]) == .devices)
        #expect(PushOpening(userInfo: [:]) == .app)
    }

    /* News of a stand-in opens its family's page and nobody's Let them in. Fails if the family is lost on the way to the tap. */
    @Test func aStandInsNoticeOpensItsFamilysPage() throws {
        let data = #"{"groupId":"\#(Self.family)","standInUserId":"\#(Self.sam)","readyAt":"2027-01-27T14:05:00.000Z"}"#
        let event = try pushEventRead(json: #"{"notification":{"id":"\#(Self.id)","kind":"takeover-asked","createdAt":"2026-12-28T14:05:00.000Z","data":\#(data)}}"#, expectedId: Self.id)
        let family = PushFamily(id: Self.family, name: "Walker", members: [PushFamilyMember(userId: Self.sam, name: "Sam", manages: false)],
                                takeover: PushTakeover(userId: Self.sam, readyAt: event.readyAt ?? 0))
        let from = TakeoverTime.moment(Date(timeIntervalSince1970: Double(event.readyAt ?? 0) / 1000), in: TimeZone(identifier: "UTC")!)
        let notice = pushTakeoverNotice(event: event, me: Self.ada, family: family, from: from, named: true)
        #expect(notice.body.contains("27 January, 14:05"))
        #expect(Self.tapped(PushOpening(notice, event: event)) == .family(groupId: Self.family))
        #expect(PushOpening(userInfo: ["push": "family", "group": "../etc"]) == .families)
    }

    /* A link's notice opens the folder it names. Fails on a tap that opens another place, or one whose userInfo names no folder. */
    @Test func aLinksNoticeOpensItsFolder() throws {
        for kind in ["link-files", "link-quarter", "link-half", "link-full"] {
            let opening = try Self.opening(kind, #"{"workspaceId":"\#(Self.family)","nodeId":"\#(Self.sam)"}"#)
            #expect(Self.tapped(opening) == .folder(id: Self.sam), "\(kind)")
        }
        #expect(PushOpening(userInfo: ["push": "folder", "folder": "../etc"]) == .app)
        #expect(PushOpening(userInfo: ["push": "folder"]) == .app)
    }

    static func summary(_ id: String, state: String = "active") -> GroupSummary {
        GroupSummary(id: id, kind: "family", name: "Lindqvist family", roles: ["members"], state: state, rosterVersion: 3, groupKeyVersion: 1)
    }

    /*
     * A tap opens Let them in only when the notice's family is the one this account is in now: one
     * about a family left since (or joined only as waiting) lands on the account's own family page,
     * nothing opened. Fails if a stale notice opens Let them in on another family's page.
     */
    @Test func onlyTheFamilyThisAccountIsInOpensLetThemIn() {
        let other = "0e0e0e0e-0e0e-4e0e-8e0e-0e0e0e0e0e0e"
        #expect(FamilySync.waitingLanding(Self.family, families: [Self.summary(Self.family)]) == .letIn(groupId: Self.family))
        #expect(FamilySync.waitingLanding(Self.family.uppercased(), families: [Self.summary(Self.family)]) == .letIn(groupId: Self.family))
        #expect(FamilySync.waitingLanding(Self.family, families: [Self.summary(other)]) == .family(groupId: other), "another family's notice opened Let them in")
        #expect(FamilySync.waitingLanding(Self.family, families: [Self.summary(Self.family, state: "accepted")]) == .family(groupId: Self.family),
                "a family this account only waits to join opened Let them in")
        #expect(FamilySync.waitingLanding(Self.family, families: []) == .account)
    }

    static func person(_ id: String, inFamily: Bool = false) -> PendingPerson {
        PendingPerson(userId: id, name: "Someone", email: "\(id)@example.com", identity: nil, inFamily: inFamily)
    }

    /*
     * Whose Let them in opens: the person named; with nobody named, whoever has waited longest and
     * can be let in (route 16 lists them oldest first). Nobody when the one named isn't waiting any
     * more (another manager let them in) or is in another family. Fails if a tap opens someone the
     * notice didn't name, or someone who can't be let in.
     */
    @Test func theNamedPersonOrTheOldestWhoCanBeLetInOpens() {
        let waiting = [Self.person(Self.ada, inFamily: true), Self.person(Self.sam)]
        #expect(FamilySync.letInTarget(waiting, waiting: Self.sam)?.userId == Self.sam)
        #expect(FamilySync.letInTarget(waiting, waiting: Self.sam.uppercased())?.userId == Self.sam)
        #expect(FamilySync.letInTarget(waiting, waiting: nil)?.userId == Self.sam, "someone in another family was opened")
        #expect(FamilySync.letInTarget(waiting, waiting: Self.ada) == nil, "someone in another family was opened")
        #expect(FamilySync.letInTarget([Self.person(Self.ada)], waiting: Self.sam) == nil, "the oldest opened in place of someone let in meanwhile")
        #expect(FamilySync.letInTarget([], waiting: nil) == nil)
    }
}
