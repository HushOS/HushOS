import Foundation
@testable import HushOSKit
import Testing

/* Invite friends' reply: the space somebody has earned and can still earn, in the web's words (invite.ts). Android has the twin. */
@Suite struct InviteTests {
    static let gb: Int64 = 1_073_741_824

    private func reward(_ count: Int, _ earned: Int64, bonus: Int64, cap: Int64) -> [String: Any] {
        ["count": count, "bytes": "\(earned * Self.gb)", "bonusBytes": "\(bonus * Self.gb)", "capBytes": "\(cap * Self.gb)"]
    }

    private func reply(joined: Int = 0, signup: [String: Any]? = nil, paid: [String: Any]? = nil) -> [String: Any] {
        ["code": "k7wq2mzp", "url": "https://hushos.com/r/k7wq2mzp", "joined": joined, "affiliates": [Any](),
         "signup": signup ?? reward(0, 0, bonus: 1, cap: 5), "paid": paid ?? reward(0, 0, bonus: 5, cap: 50)]
    }

    private func rows(_ reply: [String: Any], sells: Bool = true, pooled: Bool = false) throws -> [String: Invite.Row] {
        let rows = try #require(Invite(reply)).rows(sells: sells, pooled: pooled)
        return Dictionary(uniqueKeysWithValues: rows.map { ($0.title, $0) })
    }

    @Test func whatFriendsBringIsSaidAsFarAsItHasCome() throws {
        let none = try rows(reply())
        #expect(none["When a friend joins"] == .init(title: "When a friend joins", text: "1 GB for each of you", progress: "Up to 5 GB", seats: .init(taken: 0, total: 5)))
        #expect(none["When they take a plan"] == .init(title: "When they take a plan", text: "5 GB for you", progress: "Up to 50 GB"))
        let two = try rows(reply(joined: 2, signup: reward(2, 2, bonus: 1, cap: 5), paid: reward(1, 5, bonus: 5, cap: 50)))
        #expect(two["When a friend joins"]?.progress == "2 joined · 2 of 5 GB" && two["When a friend joins"]?.seats == .init(taken: 2, total: 5))
        #expect(two["When they take a plan"]?.progress == "1 took a plan · 5 of 50 GB")
        // Everything earned: a friend still gets theirs, and the message that goes with the link doesn't promise more.
        let full = reply(joined: 12, signup: reward(5, 5, bonus: 1, cap: 5), paid: reward(10, 50, bonus: 5, cap: 50))
        #expect(try rows(full)["When a friend joins"]?.text == "1 GB for your friend" && rows(full)["When a friend joins"]?.progress == "12 joined · all 5 GB")
        #expect(try rows(full)["When they take a plan"]?.text == "You have the most you can earn")
        #expect(Invite(full)?.message == "You get 1 GB more space." && Invite(reply())?.message == "We both get 1 GB more space.")
    }

    @Test func theMostIsAWholeNumberOfFriends() throws {
        // 2 GB a friend and a most of 5 GB: the third brings nothing, so nobody is told they can earn 5.
        let odd = try rows(reply(joined: 1, signup: reward(1, 2, bonus: 2, cap: 5)))
        #expect(odd["When a friend joins"]?.progress == "1 joined · 2 of 4 GB" && odd["When a friend joins"]?.seats == .init(taken: 1, total: 2))
        // The bonus changed since: what was earned stands, and no seat does for the same space as another.
        let changed = try rows(reply(joined: 2, signup: reward(2, 2, bonus: 2, cap: 6)))
        #expect(changed["When a friend joins"]?.progress == "2 joined · 2 of 6 GB" && changed["When a friend joins"]?.seats == nil)
        // The most was lowered under what was earned: it is all still theirs.
        #expect(try rows(reply(joined: 5, signup: reward(5, 5, bonus: 1, cap: 3)))["When a friend joins"]?.progress == "5 joined · all 5 GB")
    }

    @Test func whatWasEarnedStaysSaidWhereItIsNoLongerGiven() throws {
        let off = reply(joined: 3, signup: reward(2, 2, bonus: 0, cap: 0), paid: reward(1, 5, bonus: 5, cap: 50))
        let kept = try rows(off, sells: false)
        #expect(kept["When a friend joins"] == .init(title: "When a friend joins", text: "You earned 2 GB", progress: "3 joined"))
        #expect(kept["When they take a plan"] == .init(title: "When they take a plan", text: "You earned 5 GB", progress: "1 took a plan"))
        #expect(Invite(off)?.message == nil)
        // Never earned and not given, or no plans to take: not offered.
        #expect(try rows(reply(), sells: false)["When they take a plan"] == nil)
        let nothing = reply(joined: 0, signup: reward(0, 0, bonus: 0, cap: 0))
        #expect(try #require(Invite(nothing)).earns(sells: false) == false)
        #expect(try #require(Invite(nothing)).rows(sells: false, pooled: true).map(\.title) == ["Friends who joined", "What you see"])
        // On a family's plan what friends brought waits, and is said to.
        #expect(try rows(reply(), pooled: true)["On your family plan"]?.text == "Kept in case you leave it")
    }

    @Test func spaceIsNeverGuessedFromAReplyThatDoesNotSayIt() {
        for (key, value) in [("bytes", 1), ("bytes", "-1"), ("bytes", "1.5"), ("bytes", ""), ("bonusBytes", NSNull()), ("count", -1), ("count", "2")] as [(String, Any)] {
            var bad = reward(0, 0, bonus: 1, cap: 5)
            bad[key] = value
            #expect(Invite(reply(signup: bad)) == nil, "\(key) \(value)")
            #expect(Invite(reply(paid: bad)) == nil, "\(key) \(value)")
        }
        // As the server's bytes are read, where Foundation hands a boolean on as a number.
        for text in [#""count":true"#, #""joined":true"#] {
            let whole = #"{"code":"k7wq2mzp","url":"https://hushos.com/r/k7wq2mzp","joined":1,"signup":{"count":1,"bytes":"1","bonusBytes":"1","capBytes":"5"},"paid":{"count":1,"bytes":"1","bonusBytes":"1","capBytes":"5"}}"#
            func read(_ json: String) -> Invite? { (try? JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any]).flatMap { Invite($0) } }
            #expect(read(whole) != nil)
            #expect(read(whole.replacingOccurrences(of: text.replacingOccurrences(of: "true", with: "1"), with: text)) == nil, "\(text)")
        }
        #expect(InviteAnswer.read(status: 200, body: [:]) == nil)
        #expect(InviteAnswer.read(status: 500, body: reply()) == nil)
        // Only a server that doesn't know the page takes the row away.
        #expect(InviteAnswer.read(status: 404, body: [:]) == InviteAnswer.none)
    }
}
