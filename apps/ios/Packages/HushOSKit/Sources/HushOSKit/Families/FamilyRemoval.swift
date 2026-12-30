import Foundation
import HushOSCore

/*
 * Remove from family (docs/groups-mobile-plan.md, the web's lib/groups/removal.ts removeMember, Android's FamilyRemoval.kt).
 * In the family's turn, from start to end:
 *
 * 1. Kept on this phone (`KeptRemoval`) before anything is asked of the server, tied to the membership the manager confirmed.
 * 2. A removal of them kept unanswered goes first: a second press signs nothing new beside it.
 * 3. The plans they pay for that end with them are asked about (`endsLapsed`: those confirmed), before anything changes.
 * 4. With `demoteFirst`, managing the family is taken from them: the way out when they paused this manager.
 * 5. Their changes are paused (route 27), so nothing of theirs lands while the folders are read, and a key change already
 *    running in a folder is finished: the server takes no removal over one.
 * 6. Up to three times, since another manager may change the family first: whoever left and isn't marked left yet is marked,
 *    the folders' lists of shares are read under the pause (what they shared until then outlives them), and only then is the
 *    member list without them signed, with new keys for every folder in the same call (route 19).
 *
 * Every member list this acts on is held to the membership confirmed: someone let in again, or whose role or keys changed, is
 * never removed unasked; the manager looks again. A removal that stops with no answer goes on when the family's page is opened
 * (`continueRemovals`), and how that ended is kept to be said until read. The sheet says so whenever one is kept; anything
 * else it says lets go of the removal first, so nobody is removed later behind a "Try again".
 */
public enum RemovalStep: Sendable, Equatable { case demote, hold, finish, remove }

/* What Remove from family came to. */
public enum RemovalEnd: Sendable, Equatable {
    case removed
    /* Someone paused this manager's own changes: who, when the server says, and whether the person removed manages the family. */
    case held(by: String?, targetManages: Bool)
    /* They aren't in the family any more: nothing to remove. */
    case changed
    /* Still in it, but not as confirmed, or the server said the member list moved: nothing was done. */
    case moved
    /* Kept on this phone; goes on when the family's page is opened. */
    case pending(String)
    case failed(String)
    case wiped
    /* Plans they pay for end with this: asked first. The removal as it stands goes with the confirmation (`carried`). */
    case endsLapsed([FamilyLapsedPlan], KeptRemoval)
}

/* A removal a manager confirmed, kept on this phone until it ended for good. */
public struct KeptRemoval: Codable, Sendable, Equatable {
    /* A member's entry as a removal is held to it: the member list version it last changed at, its roles, its keys. */
    struct Membership: Codable, Sendable, Equatable {
        let since: UInt64
        let roles: [String]
        let commitment: String?

        init(since: UInt64, roles: [String], commitment: String?) { (self.since, self.roles, self.commitment) = (since, roles.sorted(), commitment) }
        init(_ member: FamilyMember) { self.init(since: member.since, roles: member.roles, commitment: member.commitment) }

        /* The entry taking managing away leaves: the same keys, at `version`. */
        func demoted(at version: UInt64) -> Membership { Membership(since: version, roles: roles.filter { $0 != "members" }, commitment: commitment) }
    }

    let userId: String
    /* Their first name as the manager saw it, for saying how it ended once they are gone. */
    let first: String
    var endsLapsed: [String]
    let demote: Bool
    let confirmed: Membership
    /* What this removal's own demotion leaves, once it is about to be signed. */
    var demoted: Membership?
    /* The call it staged last, noted before that call is kept. */
    var outboxId: String?
    /* When the manager confirmed it (seconds), or when one kept without a time was first seen. */
    var at: UInt64?
    /*
     * A kept call of it landed with nobody waiting on it, said once the family was read: true for one that took them out, false
     * for a step before that.
     */
    var landed: Bool?

    init(_ member: FamilyMember, first: String, endsLapsed: [String], demote: Bool) {
        (userId, self.first, self.endsLapsed, self.demote) = (member.userId.lowercased(), first, endsLapsed, demote)
        confirmed = Membership(member)
    }

    /* Whether `member`, their entry now, is the membership confirmed, or the one this removal's own demotion leaves. */
    func holds(_ member: FamilyMember) -> Bool {
        let now = Membership(member)
        return now == confirmed || (demote && now == demoted)
    }
}

/* How far a removal on screen is: what the sheet shows and offers. */
public struct RemovalRun: Sendable, Equatable {
    public enum Phase: Sendable, Equatable {
        case asking
        /* Asked once more, for the plans it ends: the sentence, their ids, and the removal that goes on once confirmed. */
        case askingPlans(String, ids: [String], carried: KeptRemoval)
        case running(RemovalStep)
        case done(RemovalEnd)
        case failed(String)
    }

    public private(set) var phase = Phase.asking
    /* Managing the family is taken from them first, and a key change already running was finished: steps shown only then. */
    public private(set) var demote = false
    public private(set) var finished = false
    public var running: Bool { if case .running = phase { true } else { false } }

    public init() {}

    public mutating func begin(demote: Bool) {
        (self.demote, finished) = (demote, false)
        phase = .running(demote ? .demote : .hold)
    }

    /* A step that arrives once it ended never covers what it came to. */
    public mutating func reached(_ step: RemovalStep) {
        guard running else { return }
        if step == .finish { finished = true }
        phase = .running(step)
    }

    /*
     * What it came to, a lost session's failure included, whose check may find the session standing: the sheet can always be
     * closed then. The turn of role changes ends with it, so whatever the sheet offers next can begin at once.
     */
    public mutating func ended(_ end: RemovalEnd, who: String, family: String, _ token: RoleChanges.Token, in changes: inout RoleChanges) {
        changes.end(token)
        phase = switch end {
        case .endsLapsed(let plans, let carried):
            .askingPlans(FamilyLapsedPlan.endsWhenRemoved(family: family, plans: plans, who: who), ids: plans.map(\.id), carried: carried)
        case .failed(let words): .failed(words)
        default: .done(end)
        }
    }
}

/* What a removal says, the same on every client (the web's RemoveDialog). */
public enum RemovalWords {
    public static func removed(_ who: String, from family: String) -> String { "\(who) is no longer in \(family)." }
    public static func gone(_ who: String, from family: String) -> String { "\(who) isn’t in \(family) any more." }
    public static func wiped(_ family: String) -> String { "You’re not in \(family) any more." }
    public static func moved(_ family: String) -> String { "\(family) changed while you were working on it. Try again." }
    public static let nothingChanged = "Nothing was changed."

    /* A removal kept for the next time the family's page is opened. */
    static func keptForLater(_ family: String) -> String {
        "This isn’t finished. HushOS carries on the next time you open \(family)."
    }
    /* Said once of a removal let go of before it was made; `again` where the manager can still ask for it. */
    static func notRemoved(_ who: String, from family: String, again: Bool) -> String {
        "\(who) wasn’t removed from \(family)." + (again ? " Remove them again if you still want to." : "")
    }
    static func looksDifferent(_ family: String) -> String { "\(family) looks different on this device." }
    static func keptChanging(_ family: String) -> String { "\(family) kept changing. Try again in a moment." }

    /* `holder`: whoever paused this manager, by first name; nil when the server didn't say, and nobody is named on a guess. */
    public static func held(by holder: String?, who: String, family: String) -> String {
        guard let holder else { return "Your changes in \(family) are paused, so \(who) wasn’t removed. Ask another manager, or try later." }
        return "\(holder) paused your changes in \(family), so \(who) wasn’t removed. Ask \(holder), or try later."
    }
    /* The person being removed manages the family and paused this manager first: offered with Stop managing, then remove. */
    public static func heldByThem(_ who: String, family: String) -> String {
        "\(who) also manages \(family) and paused your changes. Stop them managing it first; then HushOS removes them."
    }

    /* Why someone can't be removed yet: the family's only organizer stays until someone else is. */
    public static func blocker(_ person: String, who: String, members: [GroupDetail.Member]) -> String? {
        let organizers = members.filter { $0.state == "active" && $0.roles.contains("billing") }.map { $0.userId.lowercased() }
        guard organizers == [person.lowercased()] else { return nil }
        return "\(who) is the family’s only organizer. They need to make someone else one first."
    }

    /* As a code for `stopped`: a member's account changed, and only a manager's Continue, on the web, lets them back in. */
    static let continueFirst = "continue-first"
    static let tryAgain = "Something went wrong. Try again in a moment."

    /*
     * A removal nobody was waiting on that stopped for good: no sheet is open that says whom it was about, so the words do.
     * `said`: the server's own sentence, which for a plan they pay for is what to do about it.
     */
    static func stopped(_ who: String, from family: String, code: String?, said: String? = nil) -> String {
        switch code {
        case "payer" where said != nil, continueFirst where said != nil: notRemoved(who, from: family, again: false) + " " + said!
        // What no other press mends before somebody else did something.
        case "last-holder": notRemoved(who, from: family, again: false) + " " + FamilyLeave.managerFirst
        case "organizer": notRemoved(who, from: family, again: false) + " " + FamilyLeave.organizerFirst
        case "root-mid-rotation", "too-large": notRemoved(who, from: family, again: false) + " " + ManageWords.call(CallAnswer(status: 409, code: code), family: family)
        case "ends-lapsed": "\(who) wasn’t removed: that would end a plan they pay for. Remove them again to confirm."
        default: notRemoved(who, from: family, again: code != "forbidden")
        }
    }

    /*
     * How one that went on by itself ended, said until read; nil while it goes on, and for someone found gone already.
     * `code`: why it failed, where the server or this device has one.
     */
    static func continued(_ end: RemovalEnd, code: String?, of removal: KeptRemoval, family: String, names: [String: String]) -> String? {
        switch end {
        case .removed: return removed(removal.first, from: family)
        case .failed(let words): return stopped(removal.first, from: family, code: code, said: words)
        case .held(let by, _):
            let holder = by.flatMap { $0.lowercased() == removal.userId ? nil : names[$0.lowercased()] }
            return held(by: holder, who: removal.first, family: family)
        case .endsLapsed: return stopped(removal.first, from: family, code: "ends-lapsed")
        case .moved: return notRemoved(removal.first, from: family, again: true)
        case .changed, .pending, .wiped: return nil
        }
    }
}

extension FamilyLapsedPlan {
    /* What ends when `who` is removed, every plan named (the web's lapsedEndsWords for whoever removes them). */
    public static func endsWhenRemoved(family: String, plans: [FamilyLapsedPlan], who: String) -> String {
        let several = plans.count > 1
        let names = plans.map { word($0.name) }.joined(separator: " and ") + (several ? " plans" : " plan")
        let how = several ? "which give nothing now" : (plans.first?.paused == true ? "which is paused" : "whose payment didn’t go through")
        return "\(who) pays for the \(names) for \(family), \(how). \(several ? "They end" : "It ends") at once when they’re removed. Nothing is refunded."
    }
}

/* A removal's member list isn't the one confirmed: thrown before anything is signed over it. */
private struct NotConfirmed: Error { let present: Bool }

/*
 * A list would take in the keys of someone whose removal a manager confirmed on this phone (`people`): that removal goes
 * first, and nothing is staged. Their entry stays the one it was confirmed over.
 */
struct RemovalFirst: Error { let people: Set<String> }

/* One removal's turn: it as it was last kept, and the family as it was last read. */
private final class RemovalTurn {
    var removal: KeptRemoval
    var view: FamilyView?
    /* A key change was found running: said as a step once. */
    var finishing = false
    /* It failed with nothing said for good: the family couldn't be checked, or kept changing. */
    var undecided = false
    /* Why it failed for good, for what is said without its sheet (`RemovalWords.stopped`). */
    var code: String?
    /* Asked for just now, not one going on by itself. */
    let pressed: Bool
    init(_ removal: KeptRemoval, pressed: Bool) { (self.removal, self.pressed) = (removal, pressed) }

    func unsure(_ words: String) -> RemovalEnd {
        undecided = true
        return .failed(words)
    }

    func no(_ code: String?, _ words: String) -> RemovalEnd {
        self.code = code
        return .failed(words)
    }
}

extension FamilySync {
    static let removalRounds = 3
    /* How often the lists of shares are read again under a new pause, and how long one is counted on: the server's 15 minutes, less a margin. */
    static let removalLooks = 3
    static let holdLasts: TimeInterval = 10 * 60
    /* How long a removal may go on by itself: past this, only the manager asking again removes anyone. */
    static let goesOn: UInt64 = 3 * 24 * 60 * 60

    /*
     * `confirmed`: their entry as the page showed it. `carried`: the removal `endsLapsed` handed back, which goes on as it was
     * with the plans confirmed since.
     */
    public func removeMember(_ summary: GroupSummary, _ confirmed: FamilyMember, first: String, demoteFirst: Bool = false, endsLapsed: [String] = [],
                             carried: KeptRemoval? = nil, onStep: @escaping @Sendable (RemovalStep) -> Void = { _ in }) async throws -> RemovalEnd {
        families[summary.id] = summary.name
        summaries[summary.id] = summary
        var asked = KeptRemoval(confirmed, first: first, endsLapsed: endsLapsed, demote: demoteFirst)
        if var carried, carried.userId == asked.userId {
            carried.endsLapsed = endsLapsed
            asked = carried
        }
        let removal = asked
        return try await exclusive(summary.id) {
            do {
                return try await self.removeKept(summary, removal, pressed: true, onStep: onStep)
            } catch let error as GroupsAPIError where error.isNotMember {
                _ = await self.removedInTurn(summary.id)
                return .wiped
            }
        }
    }

    /*
     * The removals that stopped part way, each as it was asked for, once no call of the family is left unresolved. How each
     * ended is kept to be said before the removal is let go of. By user id, for the page: `landed` or `stale` when the family
     * is to be read again. Whoever has other keys than the list names goes first: removing anyone else would take those keys
     * in (`RemovalFirst`). Before all go those only to be let go of: kept too long, or of a membership that is another one now.
     * Where this account manages the family no more, all are, in any order: only a manager is told whose keys are other ones.
     * Without an answer to that, all wait for the next opening, and what landed before is still told.
     */
    func continueRemovals(_ groupId: String, names: [String: String]) async throws -> [String: CallEnd] {
        guard let summary = summaries[groupId], try records.outboxList(userId: userId, groupId: groupId).isEmpty else { return [:] }
        var out: [String: CallEnd] = [:]
        let kept = try records.removals(userId: userId, groupId: groupId)
        var view: FamilyView?
        if kept.count > 1, case .accepted(let now) = await revisedInTurn(summary).state { view = now }
        var changed: Set<String> = []
        if kept.count > 1, view.map(manages) ?? true {
            do { changed = Set(Self.changedKeys(try await api.managersDue(groupId))) } catch where Self.transient(error) { return out }
        }
        let over = { (removal: KeptRemoval) in
            Self.tooLongAgo(removal) || view.map { !$0.members.contains { $0.userId.lowercased() == removal.userId && removal.holds($0) } } ?? false
        }
        let turn = { (removal: KeptRemoval) in over(removal) ? 0 : changed.contains(removal.userId) ? 1 : 2 }
        for removal in (0 ... 2).flatMap({ place in kept.filter { turn($0) == place } }) {
            let end = try await removeKept(summary, removal, pressed: false, saying: { RemovalWords.continued($0, code: $1, of: removal, family: summary.name, names: names) })
            switch end {
            case .pending: return out
            case .wiped:
                out["wiped"] = .wiped
                return out
            case .removed: out[removal.userId] = .landed
            default: out[removal.userId] = .stale
            }
        }
        return out
    }

    /*
     * One removal, kept from before its first question until it ended for good. It stays only where there was no answer or an
     * update of HushOS is needed, or while a call of it is unresolved, and is then `pending`, which the sheet says. Any other
     * end lets go of it: after a "Try again" only a new press removes anyone (`pressed`). One that went on by itself was said
     * to be kept, so only the server's no (`saidNo`), or another membership than the one confirmed, ends it; whatever else
     * stops it, or a session that ended, leaves it for the next opening, but never for ever (`lapsed`). It is then said that
     * they weren't removed.
     */
    private func removeKept(_ summary: GroupSummary, _ asked: KeptRemoval, pressed: Bool, saying: (RemovalEnd, String?) -> String? = { _, _ in nil },
                            onStep: (RemovalStep) -> Void = { _ in }) async throws -> RemovalEnd {
        let groupId = summary.id
        let turn = RemovalTurn(asked, pressed: pressed)
        // Counted from the press; one kept without a time from now, as one a clock set back since put ahead.
        let now = Self.nowSeconds
        turn.removal.at = pressed ? now : min(asked.at ?? now, now)
        // Pressed again: the call kept for the earlier press is still this removal's, and so is what its first step was to leave.
        if asked.outboxId == nil, let before = try records.removals(userId: userId, groupId: groupId).first(where: { $0.userId == asked.userId }) {
            turn.removal.outboxId = before.outboxId
            if before.confirmed == asked.confirmed { turn.removal.demoted = before.demoted }
        }
        try records.keepRemoval(userId: userId, groupId: groupId, turn.removal)
        var end: RemovalEnd
        do {
            end = try await removeInTurn(summary, turn, onStep: onStep)
        } catch let moved as NotConfirmed {
            end = moved.present ? .moved : .changed
        } catch let error as GroupsAPIError where error.isNotMember {
            throw error
        } catch {
            let unresolved = try unresolved(groupId, turn.removal)
            if endsSession(error) {
                if pressed, !unresolved { try records.dropRemoval(userId: userId, groupId: groupId, of: asked.userId) }
                throw error
            }
            let waits = unresolved || Self.transient(error) || Self.waitsForUpdate(error) || !pressed && !Self.saidNo(error)
            end = waits ? .pending(RemovalWords.keptForLater(summary.name)) : turn.no((error as? GroupsAPIError)?.code, FamilyWords.error(error))
        }
        if turn.undecided, !pressed { end = .pending(RemovalWords.keptForLater(summary.name)) }
        if !pressed, end == .changed, asked.landed != nil { end = .removed }
        if case .pending = end {
            // Kept again: a call of it that ended on the way may have let go of it.
            try records.keepRemoval(userId: userId, groupId: groupId, turn.removal)
            return end
        }
        // One whose call landed ended with that: still in the family, they were let in again.
        if end == .removed || asked.landed != true, let words = saying(end, turn.code) {
            try records.keepUnsaid(userId: userId, groupId: groupId, FamilyRecords.UnsaidEnd(outboxId: UUID().uuidString, said: words))
        }
        try records.dropRemoval(userId: userId, groupId: groupId, of: asked.userId)
        if case .endsLapsed(let plans, _) = end { return .endsLapsed(plans, turn.removal) }
        return end
    }

    /*
     * Why a removal no call of which may still land mustn't go on by itself: whoever confirmed it doesn't manage the family
     * any more, or confirmed it too long ago; as a code for `RemovalWords.stopped`. Nil while it may.
     */
    private func lapsed(_ removal: KeptRemoval, _ view: FamilyView) -> String? {
        guard manages(view) else { return "forbidden" }
        return Self.tooLongAgo(removal) ? "too-long" : nil
    }

    private static func tooLongAgo(_ removal: KeptRemoval) -> Bool {
        let now = nowSeconds
        return now > (removal.at ?? now) + goesOn
    }

    /*
     * The family's page on a phone whose account doesn't manage it now: removals confirmed before that are let go of, or they
     * would go on if it ever did again, and each is kept to be said once. One whose signed call may still land stays.
     */
    public func letGoOfRemovals(_ summary: GroupSummary) async throws {
        let groupId = summary.id
        guard try !records.removals(userId: userId, groupId: groupId).isEmpty else { return }
        try await exclusive(groupId) { try await self.letGoInTurn(summary) }
    }
    private func letGoInTurn(_ summary: GroupSummary) async throws {
        let groupId = summary.id
        guard case .accepted(let view) = await revisedInTurn(summary).state, !manages(view) else { return }
        for removal in try records.removals(userId: userId, groupId: groupId) where try !unresolved(groupId, removal) {
            // A call of it landed before the family could be read: they're out, or were let in again since.
            var words: String?
            if !view.members.contains(where: { $0.userId.lowercased() == removal.userId }) {
                if removal.landed != nil { words = RemovalWords.removed(removal.first, from: summary.name) }
            } else if removal.landed != true, let code = lapsed(removal, view) {
                words = RemovalWords.stopped(removal.first, from: summary.name, code: code)
            }
            if let words {
                try records.keepUnsaid(userId: userId, groupId: groupId, FamilyRecords.UnsaidEnd(outboxId: UUID().uuidString, said: words))
            }
            try records.dropRemoval(userId: userId, groupId: groupId, of: removal.userId)
        }
    }

    /* Whether a call of this removal is still kept on this phone: it may have landed, and is sent again. */
    private func unresolved(_ groupId: String, _ removal: KeptRemoval) throws -> Bool {
        try records.outboxList(userId: userId, groupId: groupId).contains { kept in
            if kept.outboxId.lowercased() == removal.outboxId { return true }
            guard let opened = try? ledger.outboxOpen(groupId: groupId, outboxId: kept.outboxId, userId: userId, entry: kept.entry) else { return false }
            return Self.same(Self.route(of: opened), .remove(userId: removal.userId, endsLapsed: []))
        }
    }

    /*
     * What the sheet says of a removal whose turn threw: the failure only where nothing of it is kept, or it would be made at a
     * later opening behind a "Try again". A record that can't be read now is not none: the next opening may read it.
     */
    public func removalStopped(_ groupId: String, userId person: String, family: String, _ error: Error) -> RemovalEnd {
        let kept = (try? records.removals(userId: userId, groupId: groupId))?.contains { $0.userId == person.lowercased() } ?? true
        return kept ? .pending(RemovalWords.keptForLater(family)) : .failed(FamilyWords.error(error))
    }

    private func removeInTurn(_ summary: GroupSummary, _ turn: RemovalTurn, onStep: (RemovalStep) -> Void) async throws -> RemovalEnd {
        let groupId = summary.id
        let person = turn.removal.userId
        let later = RemovalEnd.pending(RemovalWords.keptForLater(summary.name))
        // Every call this turn signs is noted with the removal before it is kept: its end for good is the removal's too.
        let noting: (StagedCall) throws -> Void = { call in
            turn.removal.outboxId = call.outboxId.lowercased()
            try self.records.keepRemoval(userId: self.userId, groupId: groupId, turn.removal)
        }
        for kept in try records.outboxList(userId: userId, groupId: groupId) {
            let end = try await sendKept(groupId, outboxId: kept.outboxId, entry: kept.entry, only: .remove(userId: person, endsLapsed: []))
            if end == .other { continue }
            // It landed, now or long ago: they may have been let in again since, and then only a press on the member list as it
            // is removes them (`read` holds them to the entry confirmed).
            if end == .landed {
                if let stop = try await read(summary, turn) { return stop == .changed ? .removed : stop }
                // Its landing let go of the removal, and this press is a new one: kept again.
                try records.keepRemoval(userId: userId, groupId: groupId, turn.removal)
                continue
            }
            if let stopped = try await stops(summary, turn, end) { return stopped }
        }
        if let stop = try await read(summary, turn) { return stop }
        // They left by themselves meanwhile: marking them left is the whole removal. Nobody who doesn't manage the family is
        // told who left: what comes next is refused in the server's words.
        var leaving: [String] = []
        if let view = turn.view, manages(view) { leaving = try await others(groupId, than: person).departed }
        if leaving.contains(person) {
            do {
                return try await markFirst(summary, turn, leaving, noting: noting, onStep: onStep) ?? .removed
            } catch is RemovalFirst {
                return later
            }
        }

        // Asked before anything changes: the plans they pay for that give nothing, and end with them.
        let plans: [FamilyLapsedPlan]
        do {
            plans = try await api.removalPreview(groupId, userId: person)
        } catch let error as GroupsAPIError where error.code == "payer" {
            return turn.no(error.code, error.message)
        }
        if plans.contains(where: { !turn.removal.endsLapsed.contains($0.id) }) { return .endsLapsed(plans, turn.removal) }

        // With a departure waiting on a list that would keep them, the removal takes the role as well.
        if turn.removal.demote, manages(turn, person), try await !others(groupId, than: person).together {
            onStep(.demote)
            if let stop = try await waitsForThem(summary, turn) { return stop }
            if let stop = try await takeOwnKeys(summary, turn, noting: noting) { return stop }
            let end = try await callFor(summary, person: person, first: turn.removal.first, operation: .take, unchangedIsDone: true, before: { view in
                try self.confirmed(turn, view)
                // The entry this leaves if it lands, kept before it is signed: at the member list's next version, never the
                // chain's revision, which other changes move too.
                turn.removal.demoted = turn.removal.confirmed.demoted(at: view.rosterVersion + 1)
                try self.records.keepRemoval(userId: self.userId, groupId: groupId, turn.removal)
            }, check: noting) { revision, kems in
                try self.ledger.rolesBody(me: try await self.vault.ownIdentities(), identity: try await self.vault.currentIdentityEnvelope(), groupId: groupId,
                                          expectedRevision: revision, userId: person, change: .take, kems: kems)
            }
            switch end {
            case .landed: break
            case .pending, .waiting: return later
            case .refused(let words): return refused(summary, turn, words)
            case .wiped: return .wiped
            }
            if let stop = try await read(summary, turn) { return stop }
        }

        onStep(.hold)
        if let stop = try await pause(summary, turn) { return stop }
        if let stop = try await finishWalks(summary, turn, onStep: onStep) { return stop }

        onStep(.remove)
        // Found with other keys than the list names while the departed were being marked left: from then on they go on that list.
        var changedKeys = false
        for _ in 0 ..< Self.removalRounds {
            // Whoever left goes first: what the folders list of theirs now must never pass as seen while they were in.
            // Not where the one being removed has other keys now (`together`): the removal itself marks whoever left then, and
            // what is on those lists isn't counted as seen.
            let (departed, together) = try await others(groupId, than: person, changed: changedKeys)
            if !departed.isEmpty, !together {
                do {
                    if let stop = try await markFirst(summary, turn, departed, noting: noting, onStep: onStep) { return stop }
                } catch let first as RemovalFirst {
                    guard first.people.contains(person) else { return later }
                    changedKeys = true
                    continue
                }
            }
            // The pause placed again right before the folders are read, and again with them if the read outlasted it.
            // A look that got no answer (`unknown`), or outlasted every pause, counts nothing as seen and stops nothing, as on the web and Android:
            // someone being taken out mustn't stay for it. What this phone saw of theirs at an earlier check is still carried;
            // what they shared since ends with the key change, which says how many shares it ended.
            var looked = Looked.unknown
            for _ in 0 ..< Self.removalLooks {
                // Counted from before it is asked: the server's own count starts before its answer gets here.
                let placed = Self.clock()
                if let stop = try await pause(summary, turn) { return stop }
                if together { break }
                guard let view = turn.view else { return later }
                looked = try await seeShares(view, while: { Self.clock().timeIntervalSince(placed) < Self.holdLasts })
                if looked == .changed || Self.clock().timeIntervalSince(placed) < Self.holdLasts { break }
            }
            // The family moved while they were read, so nothing was kept of them: round again from the family as it is now.
            if looked == .changed {
                if let stop = try await finishWalks(summary, turn, onStep: onStep) { return stop }
                continue
            }
            var waitsForContinue = false
            let left = together ? departed : []
            let staged: Staged
            do {
                staged = try await stageOver(summary, listsKeys: true, check: noting) { view, revision, identities in
                    guard self.manages(view) else { throw StageRefused(words: PolicyWords.managersOnly) }
                    // The very list it is signed over.
                    try self.confirmed(turn, view)
                    let call = try await self.takingKeys(groupId, view, identities, going: left + [person]) { members, history in
                        try self.ledger.removalBody(me: try await self.vault.ownIdentities(), identity: try await self.vault.currentIdentityEnvelope(),
                                                    groupId: groupId, expectedRevision: revision, userId: person, rotations: try await self.liveRotations(groupId),
                                                    endsLapsed: turn.removal.endsLapsed,
                                                    also: AlsoOnList(left: left, members: members, history: history),
                                                    accountKeyVersion: try await self.vault.accountKeyVersion(), kems: Self.kems(identities))
                    }
                    if case .needsCheck(let people) = call {
                        let ask = try await self.asksFirst(groupId, people)
                        waitsForContinue = true
                        throw ask
                    }
                    return call
                }
            } catch is RemovalFirst {
                return later
            }
            if waitsForContinue { refusals[groupId] = .continueFirst }
            switch staged {
            case .wiped: return .wiped
            case .waiting: return later
            case .unchanged: return turn.unsure(RemovalWords.nothingChanged)
            case .refused(let words): return refused(summary, turn, words)
            case .call(let call):
                let end = try await sendKept(groupId, outboxId: call.outboxId, entry: call.entry, only: nil)
                if let stopped = try await stops(summary, turn, end) { return stopped }
            }
            if let stop = try await read(summary, turn) { return stop == .changed ? .removed : stop }
        }
        return turn.unsure(RemovalWords.keptChanging(summary.name))
    }

    /*
     * `departed` marked left before the removal, or, with whoever is being removed among them, as the removal, which is over
     * with that. It gives every folder new keys, finished as any running key change is before the removal goes on: nil then.
     */
    private func markFirst(_ summary: GroupSummary, _ turn: RemovalTurn, _ departed: [String], noting: @escaping (StagedCall) throws -> Void,
                           onStep: (RemovalStep) -> Void) async throws -> RemovalEnd? {
        switch try await finishDepartures(summary.id, of: turn.removal.userId, check: noting) {
        case nil: break
        case .landed?: return .removed
        case .wiped?: return .wiped
        case .refused(let words)?: return refused(summary, turn, words)
        default: return .pending(RemovalWords.keptForLater(summary.name))
        }
        let stop = try await finishWalks(summary, turn, onStep: onStep)
        return stop == .changed && departed.contains(turn.removal.userId) ? .removed : stop
    }

    /*
     * The one being removed has new keys and is owed a folder's, or everyone's new ones go at once: no list lands before one
     * that takes those in, and a removal kept here holds that one up. It ends, and the next check lists them, or offers Continue.
     */
    private func waitsForThem(_ summary: GroupSummary, _ turn: RemovalTurn) async throws -> RemovalEnd? {
        let person = turn.removal.userId
        let due = try await api.managersDue(summary.id)
        guard Self.changedKeys(due).contains(person),
              (due.grants ?? []).contains(where: { $0.userId.lowercased() == person }) || allAtOnce(summary.id, due) else { return nil }
        if let stop = try await lookAgain(summary, turn) { return stop }
        guard unlinkedKeys[summary.id]?[person] == nil else { return turn.no(RemovalWords.continueFirst, try await changedWords(summary.id, [person])) }
        return turn.no(nil, RemovalWords.tryAgain)
    }

    /*
     * This account's own new keys on the member list, with whoever has to go with them, before a call that takes nobody's in: whoever signs one signs with the
     * keys the list names. Nil once it names them; until then the removal waits, but for the server's no to that call. The
     * call is the removal's (`noting`), so a no heard of later ends it too.
     */
    private func takeOwnKeys(_ summary: GroupSummary, _ turn: RemovalTurn, noting: @escaping (StagedCall) throws -> Void) async throws -> RemovalEnd? {
        let me = userId.lowercased()
        let due = try await api.managersDue(summary.id)
        guard Self.changedKeys(due).contains(me) else { return nil }
        var done = DueDone()
        if try await takeNewKeys(summary, newKeysCalls(summary.id, due, only: [me]), &done, check: noting)?.wiped == true { return .wiped }
        if done.refused, let words = done.said.last, case .answered(let answer)? = refusals[summary.id], !Self.removalWaits(answer.code) {
            return refused(summary, turn, words)
        }
        // Another manager's phone may have taken them.
        guard !done.changed else { return nil }
        let still = try await api.managersDue(summary.id)
        guard Self.changedKeys(still).contains(me) else { return nil }
        if let stop = try await lookAgain(summary, turn) { return stop }
        let asked = heldUpBy(summary.id, still)
        if !asked.isEmpty { return turn.no(RemovalWords.continueFirst, try await changedWords(summary.id, asked)) }
        if done.refused, let words = done.said.last { return refused(summary, turn, words) }
        return .pending(RemovalWords.keptForLater(summary.name))
    }

    /* What a call removing them came to; nil when another change landed first, or someone's leaving goes first, and it is made again. */
    private func stops(_ summary: GroupSummary, _ turn: RemovalTurn, _ end: CallEnd) async throws -> RemovalEnd? {
        switch end {
        case .landed: return .removed
        case .stale: return nil
        case .pending: return .pending(RemovalWords.keptForLater(summary.name))
        case .wiped: return .wiped
        case .otherKeys, .other: return turn.unsure(RemovalWords.nothingChanged)
        case .refused(let words):
            guard case .answered(let answer)? = refusals[summary.id] else { return .failed(words) }
            switch answer.code {
            case "members-changed": return try await membersChanged(summary, turn)
            case "ends-lapsed": return .endsLapsed(FamilyLapsedPlan.list(in: answer.detail["plans"]), turn.removal)
            default: return refused(summary, turn, words)
            }
        }
    }

    /* What the refusal just met in the family's turn does to the removal: it waits where nothing definite was said, or the server said "not yet". */
    private func refused(_ summary: GroupSummary, _ turn: RemovalTurn, _ words: String) -> RemovalEnd {
        switch refusals[summary.id] {
        case .notYet?: return .pending(RemovalWords.keptForLater(summary.name))
        case .answered(let answer)? where Self.removalGoesOn(answer.code): return .pending(RemovalWords.keptForLater(summary.name))
        case .answered(let answer)? where Self.removalWaits(answer.code): return turn.unsure(words)
        case .answered(let answer)?: return turn.no(answer.code, answer.code == "payer" ? answer.message ?? words : words)
        // Someone else's account changed, which only Continue takes in: nothing here can go on by itself.
        case .continueFirst?: return turn.no(RemovalWords.continueFirst, words)
        // Refused on this device: no answer of the server's.
        case nil: return turn.unsure(words)
        }
    }

    /*
     * A refusal that ends the call but never the removal: someone else's leaving goes first, a plan is busy for a moment, or
     * HushOS has to be updated first.
     */
    static func removalGoesOn(_ code: String?) -> Bool { ["left-due", "busy", "unsupported"].contains(code) }

    /*
     * The same for a removal nobody waits on: the family or a folder of it moved meanwhile, or somebody else has something to
     * finish first. What its sheet would answer with "Try again" is tried again at the next opening, for as long as it may go
     * on (`tooLongAgo`), and held to the membership confirmed.
     */
    static func removalWaits(_ code: String?) -> Bool {
        removalGoesOn(code) || ["stale", "members-changed", "succession-due", "no-seal", "grants-due", "rotating", "not-rotating", "epoch-stale",
                                "root-moved", "document-stale", "area-moved"].contains(code)
    }

    /* The server's answer that this removal can't be made; a failure of anything else on the way isn't one. */
    private static func saidNo(_ error: Error) -> Bool {
        guard let error = error as? GroupsAPIError, let code = error.code else { return false }
        return (400 ..< 500).contains(error.status) && !transient(error) && !removalWaits(code)
    }

    /* A server or a folder's key change that wants a newer HushOS, or a key change that waits for the folder's list of shares. */
    private static func waitsForUpdate(_ error: Error) -> Bool {
        if (error as? GroupsAPIError)?.status == 426 { return true }
        if case DriveAPIError.server(426, _) = error { return true }
        guard let stopped = error as? WalkStopped else { return false }
        return stopped == .outdated || stopped.waiting
    }

    /* The family read again: nil with them in it as confirmed, otherwise what the removal says. */
    private func read(_ summary: GroupSummary, _ turn: RemovalTurn) async throws -> RemovalEnd? {
        let revised = await revisedInTurn(summary)
        switch revised.state {
        case .accepted(let view):
            turn.view = view
            guard view.members.contains(where: { $0.userId.lowercased() == turn.removal.userId }) else { return .changed }
            // Going on by itself begins only once no call is left unresolved (`resumeOutbox`): nothing of it may still land.
            if !turn.pressed, let code = lapsed(turn.removal, view) {
                return turn.no(code, RemovalWords.stopped(turn.removal.first, from: summary.name, code: code))
            }
            try confirmed(turn, view)
            return nil
        case .wiped: return .wiped
        case .fork: return turn.unsure(RemovalWords.looksDifferent(summary.name))
        case .failed:
            if let ended = endedBy, endsSession(ended) { throw ended }
            // Kept too while the app is too old for the server: it goes on once updated.
            return revised.cause == .noAnswer || revised.cause == .outdated ? .pending(RemovalWords.keptForLater(summary.name)) : turn.unsure(ManageWords.couldntCheck(summary.name))
        default: return turn.unsure(ManageWords.couldntCheck(summary.name))
        }
    }

    /* Whom Continue is for, looked for before a removal says that it waits for it, which ends it: read now, or what stops the removal. */
    private func lookAgain(_ summary: GroupSummary, _ turn: RemovalTurn) async throws -> RemovalEnd? {
        if let stop = try await read(summary, turn) { return stop }
        if let view = turn.view { try lookForUnlinked(summary.id, view, try await fetchIdentities(summary.id)) }
        return nil
    }

    /* Throws unless `view` has them as the manager confirmed them. */
    private func confirmed(_ turn: RemovalTurn, _ view: FamilyView) throws {
        guard let member = view.members.first(where: { $0.userId.lowercased() == turn.removal.userId }) else { throw NotConfirmed(present: false) }
        guard turn.removal.holds(member) else { throw NotConfirmed(present: true) }
    }

    private func manages(_ turn: RemovalTurn, _ person: String) -> Bool {
        turn.view?.members.contains { $0.userId.lowercased() == person && $0.roles.contains("members") } == true
    }

    /* Their changes paused (route 27), or paused for longer; nil once they are. */
    private func pause(_ summary: GroupSummary, _ turn: RemovalTurn) async throws -> RemovalEnd? {
        do {
            try await api.hold(summary.id, userId: turn.removal.userId)
            return nil
        } catch let error as GroupsAPIError {
            if error.isNotMember { throw error }
            switch error.code {
            case "held":
                // Not offered to be stopped managing first where that can't land either: someone else left, and marking them
                // left needs the folders this manager is kept from meanwhile.
                let person = turn.removal.userId
                var stops = manages(turn, person)
                if stops { stops = try await !others(summary.id, than: person).together }
                return .held(by: try await whoHolds(summary.id), targetManages: stops)
            case "members-changed": return try await membersChanged(summary, turn)
            default:
                if Self.transient(error) || Self.waitsForUpdate(error) { return .pending(RemovalWords.keptForLater(summary.name)) }
                turn.undecided = !Self.saidNo(error)
                return turn.no(error.code, ManageWords.call(CallAnswer(status: error.status, code: error.code), family: summary.name, first: turn.removal.first))
            }
        }
    }

    /* Who paused this manager, when the server names exactly one; nil otherwise. */
    private func whoHolds(_ groupId: String) async throws -> String? {
        do {
            let mine = (try await api.group(groupId).due?.holds ?? []).filter { $0.userId.lowercased() == userId.lowercased() }
            return mine.count == 1 ? mine[0].heldBy?.lowercased() : nil
        } catch {
            if (error as? GroupsAPIError)?.isNotMember == true || endsSession(error) { throw error }
            return nil
        }
    }

    /* The server's `members-changed`, as the family is now: gone is said only of someone who is. */
    private func membersChanged(_ summary: GroupSummary, _ turn: RemovalTurn) async throws -> RemovalEnd {
        let person = turn.removal.userId
        switch await syncInTurn(summary.id) {
        case .wiped?: return .wiped
        case .accepted(let view)?:
            guard let now = view.members.first(where: { $0.userId.lowercased() == person }) else { return .changed }
            // Still as confirmed: nothing says that this removal mustn't be made.
            turn.undecided = turn.removal.holds(now)
            // They left a moment ago: the next look marks them left.
            return try await others(summary.id, than: person).departed.contains(person) ? .pending(RemovalWords.keptForLater(summary.name)) : .moved
        default:
            turn.undecided = true
            return .moved
        }
    }

    /* Every key change running in a folder finished, the pause placed again before each: large folders add up past it. */
    private func finishWalks(_ summary: GroupSummary, _ turn: RemovalTurn, onStep: (RemovalStep) -> Void) async throws -> RemovalEnd? {
        if let stop = try await read(summary, turn) { return stop }
        for area in turn.view?.areas ?? [] {
            guard let running = area.rotation, !running.nodeId.isEmpty else { continue }
            if !turn.finishing { onStep(.finish) }
            turn.finishing = true
            if let stop = try await pause(summary, turn) { return stop }
            _ = try await walkToFinish(summary.id, WalkTarget(workspaceId: area.workspaceId, rotationId: running.id, nodeId: running.nodeId, targetEpoch: running.targetEpoch))
        }
        return nil
    }

    /*
     * Beside a removal: who left and isn't marked left yet. A list that keeps the one being removed gives them the folders'
     * new keys, so theirs would have to be judged; nobody accepts someone's keys to remove them. With new keys of theirs, one
     * list therefore marks the departed and removes them (`together`). As route 3 says (`changed`: known already to have other
     * keys): no answer throws, and the removal waits.
     */
    private func others(_ groupId: String, than person: String, changed: Bool = false) async throws -> (departed: [String], together: Bool) {
        let due = try await api.managersDue(groupId)
        let departed = Self.gone(due)
        return (departed, !departed.isEmpty && !departed.contains(person) && (changed || Self.changedKeys(due).contains(person)))
    }

    /* Whom the removals kept on this phone are about. One that can't be read throws, never read as none. */
    func removing(_ groupId: String) throws -> Set<String> {
        Set(try records.removals(userId: userId, groupId: groupId).map { $0.userId.lowercased() })
    }
}
