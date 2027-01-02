import Foundation

/*
 * A family's plan as `GET /api/billing/groups/:id` serves it to this person (packages/billing/src/api.ts,
 * GroupBillingSummary; Android's FamilyPlan): the payer and anyone holding `billing` get the manager's summary, everyone
 * else the member's glance. Read only on the phone, as all billing is: no price, checkout, portal or way to change it
 * (App Review 3.1.1, 3.1.3(f)).
 */
public struct FamilyPlan: Sendable, Equatable {
    public enum Payer: Sendable, Equatable {
        case you
        case member(String)
    }

    /* Who stores what in the family's pool, each figure as the server sent it; one it left out is nil, never 0. */
    public struct Usage: Sendable, Equatable {
        public struct Person: Sendable, Equatable {
            public let userId: String
            /* Whole GB, rounded up by the server; 0 is anything under 1 GB. */
            public let bytes: Int64
        }
        /* This person's own files, exact. */
        public let own: Int64?
        /* Every family folder together, in whole GB rounded up. */
        public let folders: Int64?
        /* Each member's own files, largest first: sent to those who manage the family only. */
        public let members: [Person]?
    }

    /* The live plan's tier ("Family Pro", without "(monthly)"); nil while none is live. */
    public let name: String?
    /* A plan Polar still holds whose payment failed, or that is paused, while none is live. */
    public let lapsed: LapsedPlan?
    /* The family's pool: every family folder and pooled member's files against the plan's storage. */
    public let used: Int64?
    public let quota: Int64?
    public let usage: Usage?
    /* The paid places, in the manager's summary only. */
    public let places: GroupDetail.Seats?
    public let payer: Payer?

    /* Nil when billing is off on this server, or the answer isn't one this build reads. */
    public init?(json: [String: Any]) {
        guard json["enabled"] as? Bool == true, let view = json["view"] as? String else { return nil }
        func bytes(_ value: Any?) -> Int64? { (value as? String).flatMap(Int64.init).flatMap { $0 >= 0 ? $0 : nil } }
        func text(_ value: Any?) -> String? { (value as? String).flatMap { $0.trimmingCharacters(in: .whitespaces).isEmpty ? nil : $0 } }
        let storage = json["storage"] as? [String: Any]
        // Files and the Trash, which is what a plan has to hold; everything where the server doesn't tell them apart.
        used = bytes(storage?["filesBytes"]) ?? bytes(storage?["usedBytes"])
        quota = bytes(storage?["quotaBytes"])
        let sent = json["usage"] as? [String: Any]
        usage = sent.map { sent in
            Usage(own: bytes(sent["ownBytes"]), folders: bytes(sent["foldersBytes"]),
                  members: (sent["members"] as? [[String: Any]])?.compactMap { row in
                      guard let id = text(row["userId"]), let size = bytes(row["ownBytesRounded"]) else { return nil }
                      return Usage.Person(userId: id, bytes: size)
                  })
        }
        let held = json["lapsedPlan"] as? [String: Any]
        let ended = text(held?["productName"]).map { LapsedPlan(productName: $0, paused: held?["standing"] as? String == "paused") }
        switch view {
        case "member":
            name = json["hasPlan"] as? Bool == true ? text(json["planName"]).map(planTier) : nil
            lapsed = ended
            places = nil
            // The glance names nobody who pays, but tells the payer it is them.
            payer = held?["youPay"] as? Bool == true ? .you : nil
        case "manage":
            name = text((json["subscription"] as? [String: Any])?["productName"]).map(planTier)
            lapsed = name == nil ? ended : nil
            let seats = json["seats"] as? [String: Any]
            if let used = seats?["used"] as? Int, let limit = seats?["limit"] as? Int { places = GroupDetail.Seats(used: used, limit: limit) } else { places = nil }
            let paying = json["payer"] as? [String: Any]
            payer = paying?["you"] as? Bool == true ? .you : text(paying?["userId"]).map(Payer.member)
        default:
            return nil
        }
    }
}

/*
 * What the family page's Plan and storage says (Android's FamilyPlanLines), in the web's words. Pure, so what the phone
 * says is tested without a screen. Nil when there is nothing to say: no pool, no plan and none that lapsed.
 */
public struct FamilyPlanLines: Sendable, Equatable {
    public struct Row: Sendable, Equatable, Identifiable {
        public let id: String
        public let label: String
        public let value: String
        init(_ label: String, _ value: String, id: String? = nil) { (self.id, self.label, self.value) = (id ?? label, label, value) }
    }

    /* The pool's meter: what is free over it, and what it holds of what. */
    public struct Pool: Sendable, Equatable {
        public let free: Int64
        public let used: Int64
        public let quota: Int64
    }

    public static let full = "The family’s storage is full"

    public let pool: Pool?
    public let storage: [Row]
    public let plan: [Row]

    /*
     * `allowance`: this account's own figures. While its files draw from this family's pool they say what is free, uploads
     * in flight taken off, which the summary's `used` leaves out; otherwise the summary's own arithmetic, as on the web.
     * Without a used figure nothing is said to be free. `roles`: what this account holds in the family now. Each person's
     * use is for `members` or `billing`, and who pays for `billing` (packages/billing/src/groups.ts, usageFor and the
     * manager's view): one that lost the role is shown neither from the last answer.
     */
    public static func of(_ plan: FamilyPlan, groupId: String, me: String, roles: [String], members: [GroupDetail.Member]?, seats: GroupDetail.Seats?, allowance: StorageAllowance?) -> FamilyPlanLines? {
        let quota = plan.quota.flatMap { $0 > 0 ? $0 : nil }
        guard quota != nil || plan.name != nil || plan.lapsed != nil else { return nil }
        func member(_ id: String) -> GroupDetail.Member? { members?.first { $0.userId.lowercased() == id.lowercased() } }
        // By the family's list and by its member list, whichever heard of a change first.
        func holds(_ any: Set<String>) -> Bool { !any.isDisjoint(with: roles) && member(me).map { !any.isDisjoint(with: $0.roles) } != false }

        let pool = quota.flatMap { quota -> Pool? in
            guard let used = plan.used else { return nil }
            let own = allowance.flatMap { $0.pool?.groupId.lowercased() == groupId.lowercased() ? $0.free : nil }
            return Pool(free: own ?? max(0, quota - used), used: used, quota: quota)
        }

        var storage: [Row] = []
        if quota != nil, let usage = plan.usage {
            if let people = usage.members, holds(["members", "billing"]) {
                storage = people.map { person in
                    let who = person.userId.lowercased() == me.lowercased() ? "You" : member(person.userId).flatMap { lineName($0.name, email: $0.email) } ?? "Someone in the family"
                    return Row(who, person.bytes == 0 ? "Under 1 GB" : formatQuota(person.bytes), id: person.userId)
                }
            } else if let own = usage.own {
                storage.append(Row("Your files", formatSpace(own)))
            }
            if let folders = usage.folders { storage.append(Row("Family folders", folders == 0 ? "None" : formatQuota(folders))) }
        }

        var rows: [Row] = []
        if let name = plan.name { rows.append(Row("Plan", [name, quota.map(formatQuota)].compactMap { $0 }.joined(separator: ", "))) }
        else if let lapsed = plan.lapsed {
            rows.append(Row("Plan", lapsed.paused ? "\(lapsed.name), paused" : lapsed.name))
            if !lapsed.paused { rows.append(Row("Payment", "Didn’t go through")) }
        }
        // A member's glance carries no places: the family's own, which billing writes from the same plan (the web's placesOf).
        if plan.name != nil, let places = plan.places ?? seats { rows.append(Row("Places", "\(places.used) of \(places.limit) taken")) }
        // Who pays, only as the server named them, never guessed from roles.
        switch plan.payer {
        case .you: rows.append(Row("Paid by", "You"))
        case .member(let id): if holds(["billing"]), let who = member(id) { rows.append(Row("Paid by", personLine(who.name, email: who.email))) }
        case nil: break
        }
        return FamilyPlanLines(pool: pool, storage: storage, plan: rows)
    }
}

/*
 * The page's Plan and storage as it stands. The part is there while its answer is awaited or couldn't be had, and goes only
 * when the server said there is nothing to show; what was shown stays through a later read that failed.
 */
public enum FamilyPlanShown: Sendable, Equatable {
    case reading, failed, lines(FamilyPlanLines), nothing

    public static func of<Read>(_ read: PageRead<Read>?, lines: (Read) -> FamilyPlanLines?) -> FamilyPlanShown {
        guard let read else { return .reading }
        if let value = read.value { return lines(value).map(FamilyPlanShown.lines) ?? .nothing }
        return read.problem == nil ? .reading : .failed
    }
}

extension Auth {
    /* The family's plan as this session's account may see it; nil when billing is off on this server. */
    public static func familyPlan(_ groupId: String, as owner: SharedKeychain.Session?) async throws -> FamilyPlan? {
        guard UUID(uuidString: groupId) != nil else { return nil }
        return FamilyPlan(json: try await call("/api/billing/groups/\(groupId.lowercased())", as: owner))
    }
}
