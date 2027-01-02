import Foundation
import Testing
@testable import HushOSKit

/*
 * The family's plan and storage on the phone, read only (Android's FamilyPlanTest): the plan, the pool, who stores what and
 * who pays as the server says them, and no way from any family or account screen to where plans are bought or changed (App
 * Review 3.1.1, 3.1.3(f)).
 */
@Suite struct FamilyPlanTests {
    static let gib: Int64 = 1_073_741_824
    static let group = "8f0c2a4e-1b3d-4c5e-9f60-718293a4b5c6"
    static let sam = GroupDetail.Member(userId: "b7a3c9e0-0000-4000-8000-000000000001", name: "Sam Lindqvist", email: "sam@example.org", state: "active", roles: ["billing", "members"])
    static let maya = GroupDetail.Member(userId: "b7a3c9e0-0000-4000-8000-000000000002", name: "Maya Lindqvist", email: "maya@example.org", state: "active", roles: [])

    private func plan(_ json: String) throws -> FamilyPlan? {
        FamilyPlan(json: try #require(JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any]))
    }

    private func lines(_ json: String, me: String = maya.userId, roles: [String]? = nil, seats: GroupDetail.Seats? = nil, allowance: StorageAllowance? = nil) throws -> FamilyPlanLines? {
        let members = [Self.sam, Self.maya]
        return FamilyPlanLines.of(try #require(try plan(json)), groupId: Self.group, me: me, roles: roles ?? members.first { $0.userId == me }?.roles ?? [], members: members, seats: seats, allowance: allowance)
    }

    private func said(_ rows: [FamilyPlanLines.Row]?) -> [String] { rows?.map { "\($0.label): \($0.value)" } ?? ["nothing"] }

    private func allowance(pool: String, available: Int64) throws -> StorageAllowance {
        let body = #"{"workspaceId":"w","quotaBytes":"\#(800 * Self.gib)","usedBytes":"\#(214 * Self.gib)","reservedBytes":"0","availableBytes":"\#(available)","pool":{"groupId":"\#(pool)","name":"Lindqvist family"}}"#
        return try JSONDecoder().decode(StorageAllowance.self, from: Data(body.utf8))
    }

    /*
     * A member's glance: their own files and the family folders, the plan's tier with the pool's size, the family's places,
     * and never what somebody else stores or who pays (the server sends neither). Fails if the glance names anybody, or
     * keeps "(yearly)" in the plan's name.
     */
    @Test func aMemberSeesTheirOwnFilesAndNobodyElses() throws {
        let shown = try #require(try lines("""
        {"enabled":true,"view":"member","hasPlan":true,"planName":"Family Plus (yearly)","lapsedPlan":null,
         "storage":{"usedBytes":"\(214 * Self.gib)","quotaBytes":"\(800 * Self.gib)"},
         "usage":{"ownBytes":"\(41 * Self.gib)","foldersBytes":"\(96 * Self.gib)"}}
        """, seats: GroupDetail.Seats(used: 2, limit: 4)))
        #expect(shown.pool == FamilyPlanLines.Pool(free: 586 * Self.gib, used: 214 * Self.gib, quota: 800 * Self.gib))
        #expect(said(shown.storage) == ["Your files: 41 GB", "Family folders: 96 GB"])
        #expect(said(shown.plan) == ["Plan: Family Plus, 800 GB", "Places: 2 of 4 taken"])
    }

    /*
     * A manager's: each person as the server lists them, "You" for this account, its zeroes as "Under 1 GB" and "None".
     * A figure it left out says nothing, never 0. Fails if a missing figure reads as an empty one, or a person is misnamed.
     */
    @Test func aManagerSeesEachPersonAsSentAndNothingForWhatWasNotSent() throws {
        func usage(_ sent: String) -> String {
            #"{"enabled":true,"view":"manage","subscription":{"productName":"Family Plus (monthly)"},"payer":null,"seats":{"used":3,"limit":4},"storage":{"usedBytes":"0","quotaBytes":"\#(800 * Self.gib)"}\#(sent)}"#
        }
        let people = #"[{"userId":"\#(Self.maya.userId)","ownBytesRounded":"\#(77 * Self.gib)"},{"userId":"\#(Self.sam.userId.uppercased())","ownBytesRounded":"0"},{"userId":"gone","ownBytesRounded":"\#(Self.gib)"},{"userId":"no-figure"}]"#
        let all = try lines(usage(#","usage":{"ownBytes":"5","foldersBytes":"0","members":\#(people)}"#), me: Self.sam.userId, seats: GroupDetail.Seats(used: 1, limit: 1))
        #expect(said(all?.storage) == ["Maya Lindqvist: 77 GB", "You: Under 1 GB", "Someone in the family: 1 GB", "Family folders: None"])
        #expect(said(all?.plan) == ["Plan: Family Plus, 800 GB", "Places: 3 of 4 taken"], "the summary's own places come first")
        #expect(said(try lines(usage(""))?.storage) == [])
        #expect(said(try lines(usage(#","usage":{"ownBytes":null}"#))?.storage) == [])
        #expect(said(try lines(usage(#","usage":{"ownBytes":"\#(Self.gib)"}"#))?.storage) == ["Your files: 1 GB"])
    }

    /*
     * Each person's use, and who pays, go with the role that may see them, whatever the last answer carried: for one without
     * `members` or `billing` the page is a member's again, their own files only. A role either list has lost counts as lost.
     * Fails if somebody else's use stays on the screen of a person who no longer manages the family.
     */
    @Test func othersUseGoesWithTheRole() throws {
        let last = #"{"enabled":true,"view":"manage","subscription":{"productName":"Family"},"payer":{"userId":"\#(Self.maya.userId)","you":false},"storage":{"usedBytes":"\#(9 * Self.gib)","quotaBytes":"\#(800 * Self.gib)"},"usage":{"ownBytes":"\#(2 * Self.gib)","foldersBytes":"0","members":[{"userId":"\#(Self.maya.userId)","ownBytesRounded":"\#(7 * Self.gib)"}]}}"#
        #expect(said(try lines(last, me: Self.sam.userId)?.storage) == ["Maya Lindqvist: 7 GB", "Family folders: None"])
        #expect(said(try lines(last, me: Self.sam.userId, roles: ["members"])?.storage) == ["Maya Lindqvist: 7 GB", "Family folders: None"])
        // The family's list says it is gone while the member list, read earlier, still has it.
        let gone = try lines(last, me: Self.sam.userId, roles: [])
        #expect(said(gone?.storage) == ["Your files: 2 GB", "Family folders: None"])
        #expect(gone?.plan.contains { $0.label == "Paid by" } == false)
        // And the other way round: Maya holds nothing in the member list.
        #expect(said(try lines(last, me: Self.maya.userId, roles: ["billing", "members"])?.storage) == ["Your files: 2 GB", "Family folders: None"])
    }

    /*
     * What is free is this account's own figure while its files draw from this family's pool: uploads in flight come off it,
     * and the family's `usedBytes` leaves them out. Another family's figure is never used. Fails if the page promises space
     * an upload would be refused, or another pool's.
     */
    @Test func freeSpaceIsWhatAnUploadCanTake() throws {
        let json = #"{"enabled":true,"view":"member","hasPlan":true,"planName":"Family Plus","storage":{"usedBytes":"\#(214 * Self.gib)","quotaBytes":"\#(800 * Self.gib)"}}"#
        #expect(try lines(json, allowance: allowance(pool: Self.group.uppercased(), available: 580 * Self.gib))?.pool?.free == 580 * Self.gib)
        #expect(try lines(json, allowance: allowance(pool: "another", available: 3 * Self.gib))?.pool?.free == 586 * Self.gib)
        let over = #"{"enabled":true,"view":"member","hasPlan":true,"planName":"Family","storage":{"usedBytes":"\#(3 * Self.gib)","quotaBytes":"\#(2 * Self.gib)"}}"#
        #expect(try lines(over)?.pool?.free == 0, "a family over its storage showed less than nothing")
        // Earlier versions make room by themselves: files and the Trash are what the plan holds.
        let kept = json.replacingOccurrences(of: #""storage":{"#, with: #""storage":{"filesBytes":"\#(200 * Self.gib)","#)
        #expect(try lines(kept)?.pool?.used == 200 * Self.gib)
        // No used figure (left out, or none a phone can read): no meter and nothing free, and what else was sent is still said.
        for used in ["", #""usedBytes":"-1","#, #""usedBytes":"lots","#] {
            let unsaid = try lines(#"{"enabled":true,"view":"member","hasPlan":true,"planName":"Family","storage":{\#(used)"quotaBytes":"\#(800 * Self.gib)"},"usage":{"ownBytes":"\#(Self.gib)"}}"#,
                                   allowance: allowance(pool: Self.group, available: 800 * Self.gib))
            #expect(unsaid?.pool == nil)
            #expect(said(unsaid?.storage) == ["Your files: 1 GB"])
            #expect(said(unsaid?.plan) == ["Plan: Family, 800 GB"])
        }
    }

    /*
     * Who pays, as the server's `payer` names them and route 3 knows them: "You" for the payer. Fails if the phone names a
     * payer from anything else (a role), or somebody route 3 doesn't list.
     */
    @Test func whoPaysIsOnlyWhomTheServerNames() throws {
        func paidBy(_ payer: String) throws -> String? {
            try lines(#"{"enabled":true,"view":"manage","subscription":{"productName":"Family (monthly)"},"storage":{"usedBytes":"0","quotaBytes":"\#(1024 * Self.gib)"},"payer":\#(payer)}"#, me: Self.sam.userId)?
                .plan.first { $0.label == "Paid by" }?.value
        }
        #expect(try paidBy(#"{"userId":"\#(Self.sam.userId.uppercased())","you":false}"#) == "Sam Lindqvist (sam@example.org)")
        #expect(try paidBy(#"{"userId":"x","you":true}"#) == "You")
        #expect(try paidBy(#"{"userId":"someone-else","you":false}"#) == nil)
        #expect(try paidBy("null") == nil)
    }

    /*
     * No live plan: a lapsed one with what happened to it, and no places; a pool emptied (quota 0) shows none; a plan that ended
     * or was never live is nothing to show, so the page has no such part. Billing off, or an answer this build can't read,
     * is no plan at all. Fails if any of these reads as a live plan.
     */
    @Test func withoutALivePlanNoneIsClaimed() throws {
        let failed = try lines("""
        {"enabled":true,"view":"member","hasPlan":false,"planName":null,"storage":{"usedBytes":"\(Self.gib)","quotaBytes":"0"},"usage":{"ownBytes":"\(Self.gib)"},
         "lapsedPlan":{"productName":"Family Pro (monthly)","standing":"payment-failed","youPay":true}}
        """, seats: GroupDetail.Seats(used: 2, limit: 1))
        #expect(failed?.pool == nil)
        #expect(said(failed?.storage) == [])
        #expect(said(failed?.plan) == ["Plan: Family Pro", "Payment: Didn’t go through", "Paid by: You"])
        let paused = try lines(#"{"enabled":true,"view":"manage","subscription":null,"lapsedPlan":{"productName":"Family","standing":"paused"},"payer":null,"storage":null,"seats":{"used":1,"limit":1}}"#)
        #expect(said(paused?.plan) == ["Plan: Family, paused"])
        #expect(try lines(#"{"enabled":true,"view":"member","hasPlan":false,"planName":"Family Pro","storage":null}"#) == nil)
        #expect(try lines(#"{"enabled":true,"view":"manage","subscription":null,"lastPlan":{"productName":"Family"},"storage":null}"#) == nil)
        #expect(try plan(#"{"enabled":false,"view":"member","hasPlan":false}"#) == nil)
        #expect(try plan(#"{"enabled":true,"view":"owner"}"#) == nil)
    }

    /*
     * The part is there until the server says there is nothing to show: while it is read, and saying so when it couldn't be;
     * figures already shown stay through a later read that failed, and billing turned off takes them away. Fails if the part
     * comes and goes with the connection, or an old plan outlives the answer that there is none.
     */
    @Test func thePartGoesOnlyWhenTheServerSaysThereIsNothing() {
        let plan = FamilyPlanLines(pool: nil, storage: [], plan: [])
        func shown(_ read: PageRead<FamilyPlanLines?>?) -> FamilyPlanShown { FamilyPlanShown.of(read) { $0 } }
        #expect(shown(nil) == .reading)
        var read = PageRead<FamilyPlanLines?>()
        let first = read.ask()
        #expect(shown(read) == .reading)
        read.fail("Check your connection.", to: first)
        #expect(shown(read) == .failed)
        read.answer(plan, to: read.ask())
        read.fail("Check your connection.", to: read.ask())
        #expect(shown(read) == .lines(plan))
        read.answer(nil, to: read.ask())
        #expect(shown(read) == .nothing)
    }

    /*
     * No family screen, nor Settings' own pages, holds a way to a billing page: no link, no web address, no checkout,
     * portal or pricing route, and no word that sells. Fails as soon as one is added.
     */
    @Test func noFamilyOrAccountScreenLinksToBilling() throws {
        let app = Checkout.root.appendingPathComponent("apps/ios/App")
        let families = try FileManager.default.contentsOfDirectory(at: app.appendingPathComponent("Families"), includingPropertiesForKeys: nil).filter { $0.pathExtension == "swift" }
        #expect(families.contains { $0.lastPathComponent == "FamilyPlanPart.swift" }, "the family's screens weren't found")
        let screens = families + ["Account/AccountView.swift", "Account/SettingsPages.swift"].map { app.appendingPathComponent($0) }
        let ways = try [
            #"openURL|UIApplication\.shared\.open|(^|[^A-Za-z])Link\("#,
            // The browser sheet opens the privacy policy, the terms and Help from here, and nothing else.
            #"PolicyLinks\.(open|present)\((?!Auth\.(privacy|terms|support)URL\()"#, #"SFSafariViewController\((?!url: url\)$)"#,
            #"https?://"#, #"/(billing|pricing|checkout|portal|plans)\b"#,
            #"(?i)\b(upgrade|checkout|polar|portal|subscribe|buy)\b"#,
        ].map { try Regex($0) }
        var found: [String] = []
        for file in screens {
            for (at, line) in try String(contentsOf: file, encoding: .utf8).components(separatedBy: "\n").enumerated() {
                let trimmed = line.trimmingCharacters(in: .whitespaces)
                if trimmed.hasPrefix("//") || trimmed.hasPrefix("*") || trimmed.hasPrefix("/*") { continue }
                let code = line.components(separatedBy: " // ")[0]
                if ways.contains(where: { code.firstMatch(of: $0) != nil }) { found.append("\(file.lastPathComponent):\(at + 1): \(trimmed)") }
            }
        }
        #expect(found == [])
    }
}
