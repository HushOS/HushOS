import Foundation

/*
 * Invite friends (`GET /api/billing/referrals`; packages/billing/src/api.ts, ReferralSummary): the
 * account's link and code, and the space friends brought. Every figure is the server's: a self-hosted
 * one can give another amount, another most, or nothing at all. Only how many joined, never who. The
 * rules and words are the web's (apps/web/src/lib/billing/invite.ts and its page).
 */
public struct Invite: Sendable, Equatable {
    /* One kind of reward: how many friends it came from, what it has given, what one more gives, and the most. */
    public struct Reward: Sendable, Equatable {
        public let count: Int
        public let earned: Int64
        public let bonus: Int64
        private let cap: Int64

        public init(count: Int, bytes: Int64, bonusBytes: Int64, capBytes: Int64) {
            (self.count, earned, bonus, cap) = (count, bytes, bonusBytes, capBytes)
        }

        /* Nil unless all four are there: space somebody is owed is never guessed. */
        init?(_ json: Any?) {
            guard let json = json as? [String: Any], let count = Invite.count(json["count"]), let bytes = Self.bytes(json["bytes"]),
                  let bonus = Self.bytes(json["bonusBytes"]), let cap = Self.bytes(json["capBytes"]) else { return nil }
            self.init(count: count, bytes: bytes, bonusBytes: bonus, capBytes: cap)
        }

        /* Bytes come as digits in a string; more than fit a phone's number are the most that do. */
        private static func bytes(_ value: Any?) -> Int64? {
            guard let text = value as? String, !text.isEmpty, text.utf8.allSatisfy({ (48 ... 57).contains($0) }) else { return nil }
            return Int64(text) ?? .max
        }

        /* A friend brings a whole bonus or none, so the most is a number of bonuses, not the cap itself. */
        private var left: Int64 { bonus > 0 && cap > earned ? (cap - earned) / bonus : 0 }
        public var most: Int64 { earned + left * bonus }
        /* Whether this server gives it at all. */
        public var given: Bool { bonus > 0 }
        public var full: Bool { left == 0 }

        /* How far it has come: "Up to 5 GB", "2 joined · 2 of 5 GB", "12 joined · all 5 GB". */
        func progress(_ number: Int, _ did: String) -> String {
            let who = number > 0 ? "\(number) \(did)" : nil
            let space: String? = if most == 0 { nil }
                else if earned == 0 { "\(who == nil ? "Up" : "up") to \(formatSpace(most))" }
                else if full { "all \(formatSpace(earned))" }
                else { outOf }
            return [who, space].compactMap(\.self).joined(separator: " · ")
        }

        /* "2 of 5 GB", or "500 MB of 1 GB" where the units differ. */
        private var outOf: String {
            let (now, all) = (formatSpace(earned), formatSpace(most))
            let unit = all.lastIndex(of: " ").map { String(all[$0...]) } ?? ""
            return "\(!unit.isEmpty && now.hasSuffix(unit) ? String(now.dropLast(unit.count)) : now) of \(all)"
        }

        /*
         * One seat for each friend who can still bring space, or has; words alone outside 2 to 10. Where that many of
         * today's bonus isn't what was earned, the bonus has changed since, and no seat stands for the same space as another.
         */
        public var seats: Seats? {
            guard given, count <= 10, Int64(count).multipliedReportingOverflow(by: bonus) == (earned, false) else { return nil }
            let total = most / bonus
            return (2 ... 10).contains(total) ? Seats(taken: count, total: Int(total)) : nil
        }
    }

    public struct Seats: Sendable, Equatable {
        public let taken: Int
        public let total: Int
    }

    /* One line of the page: what it is, what it says, how far it has come. */
    public struct Row: Sendable, Equatable, Identifiable {
        public let title: String
        public let text: String
        public var progress: String?
        public var seats: Seats?
        public var id: String { title }
    }

    public let code: String
    public let url: URL
    public let joined: Int
    public let signup: Reward
    public let paid: Reward

    /* Nil when the body isn't an invite. */
    init?(_ json: [String: Any]) {
        guard let code = json["code"] as? String, !code.isEmpty, let link = json["url"] as? String, let url = URL(string: link), ["https", "http"].contains(url.scheme),
              let joined = Self.count(json["joined"]), let signup = Reward(json["signup"]), let paid = Reward(json["paid"]) else { return nil }
        (self.code, self.url, self.joined, self.signup, self.paid) = (code, url, joined, signup, paid)
    }

    /* A number of friends: a whole one, and never the boolean Foundation would hand on as 1. */
    fileprivate static func count(_ value: Any?) -> Int? {
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(), let count = value as? Int, count >= 0 else { return nil }
        return count
    }

    /* The link as it reads: without the https:// every one has. */
    public var shownLink: String {
        let text = url.absoluteString
        return text.hasPrefix("https://") ? String(text.dropFirst(8)) : text
    }

    /* What goes with the link when it is shared; nothing where a friend brings no space. */
    public var message: String? { signup.given ? "\(signup.full ? "You" : "We both") get \(formatSpace(signup.bonus)) more space." : nil }

    /* Whether there is, or was, anything to earn: the rows are "Space you earn" then. `sells`: whether this server sells plans. */
    public func earns(sells: Bool) -> Bool { showsSignup || showsPaid(sells) }
    // A reward that is off, or a server that sells no plans, still shows what was earned before.
    private var showsSignup: Bool { signup.given || signup.earned > 0 }
    private func plansPay(_ sells: Bool) -> Bool { sells && paid.given && paid.most > 0 }
    private func showsPaid(_ sells: Bool) -> Bool { plansPay(sells) || paid.earned > 0 }

    /* `pooled`: the storage is a family's while on its plan, and what friends brought waits. */
    public func rows(sells: Bool, pooled: Bool) -> [Row] {
        var rows: [Row] = []
        if showsSignup {
            let bonus = formatSpace(signup.bonus)
            rows.append(Row(
                title: "When a friend joins",
                text: !signup.given ? "You earned \(formatSpace(signup.earned))" : signup.full ? "\(bonus) for your friend" : "\(bonus) for each of you",
                progress: signup.given ? signup.progress(joined, "joined") : "\(joined) joined", seats: signup.seats
            ))
        } else {
            rows.append(Row(title: "Friends who joined", text: joined > 0 ? "\(joined)" : "None yet"))
        }
        if showsPaid(sells) {
            let pays = plansPay(sells)
            rows.append(Row(
                title: "When they take a plan",
                text: !pays ? "You earned \(formatSpace(paid.earned))" : paid.full ? "You have the most you can earn" : "\(formatSpace(paid.bonus)) for you",
                progress: pays ? paid.progress(paid.count, "took a plan") : "\(paid.count) took a plan"
            ))
        }
        if earns(sells: sells) {
            if pooled { rows.append(Row(title: "On your family plan", text: "Kept in case you leave it")) }
            rows.append(Row(title: "How long it lasts", text: "As long as you have your account"))
        }
        rows.append(Row(title: "What you see", text: "How many joined, never who they are or their files"))
        return rows
    }
}

/* What a server says of the account's invite; an older one doesn't know the page, and Settings has no row for it. */
public enum InviteAnswer: Sendable, Equatable {
    case none, served(Invite)

    static func read(status: Int, body: [String: Any]) -> InviteAnswer? {
        if status == 404 { return InviteAnswer.none }
        return status == 200 ? Invite(body).map(served) : nil
    }
}

extension Auth {
    /* `owner`: the session to ask as (a store's own). Throws when the server can't be asked or its answer isn't one. */
    public static func invite(as owner: SharedKeychain.Session? = nil) async throws -> InviteAnswer {
        let reply = try await request("/api/billing/referrals", as: owner)
        if let answer = InviteAnswer.read(status: reply.status, body: reply.body) { return answer }
        throw refusal(reply, whole: false, lost: StepWords.lostChange) ?? AuthError.message("Your invite didn’t load.")
    }
}

/*
 * How many seats this phone last showed as taken, so a friend who joined since takes theirs once, the
 * first time it is seen here. The account's: out of backups and gone with it.
 */
public enum InviteSeats {
    static let file = "invite-seats.json"
    public static func seen() -> Int? { Unbacked.read(Int.self, file) }
    public static func see(_ taken: Int) { Unbacked.write(taken, file) }
}
