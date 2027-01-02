import Foundation
import HushOSCore

/*
 * A family's stand-in asking to take it over, and taking it over (docs/groups-design.md 3.7). Taking over is a call of the outbox
 * like every other change of the family, kept and sent again, though whoever makes it doesn't manage the family until it lands.
 * The web's twin is lib/families/taking-over.ts, Android's FamilyTakeover.kt.
 */
public enum TakeoverWords {
    public static let notStandIn = "You’re not the stand-in any more."
    public static let paused = "A manager paused your changes for now."
    static func askFrom(_ day: String) -> String { "Someone asked recently. You can ask from \(day)." }
    static func from(_ day: String) -> String { "You can take over from \(day)." }
    /* In the stand-in's row, for everybody in the family: nothing happens by itself once the day has come. */
    public static func when(_ ready: Date, past: Bool) -> String { past ? "Can take over now" : "Can take over from \(TakeoverTime.day(ready))" }
    static let ended = "The takeover has ended."
    public static func landed(_ family: String) -> String { "You now manage \(family)" }

    /* What a refusal of asking or taking over says; nil where it is none of its own. */
    static func of(_ answer: CallAnswer) -> String? {
        let day = (answer.detail["readyAt"] as? String).flatMap(parseDate).map { TakeoverTime.day($0) }
        switch answer.code {
        case "takeover-wait": return day.map(askFrom)
        case "takeover-not-due": return day.map(from) ?? ended
        case "held": return paused
        case "forbidden": return notStandIn
        case "unsupported": return StandInWords.notOffered
        default: return nil
        }
    }
}

extension FamilySync {
    /*
     * Asked: everybody who manages the family is told, and the server counts the days. Nil once it runs, else why not. In the
     * family's turn with what follows from the answer: a not-member from before a check accepted the family never ends it after.
     */
    public func askTakeover(_ summary: GroupSummary) async throws -> String? {
        try await exclusive(summary.id) { try await self.askTakeoverInTurn(summary) }
    }

    private func askTakeoverInTurn(_ summary: GroupSummary) async throws -> String? {
        let answer = try await api.askTakeover(summary.id)
        if (200 ..< 300).contains(answer.status) {
            outdateLists()
            return nil
        }
        if answer.status == 404, answer.code == "not-member" {
            _ = await removedInTurn(summary.id)
            return ManageWords.call(answer, family: summary.name)
        }
        return TakeoverWords.of(answer) ?? "Couldn’t ask. \(ManageWords.call(answer, family: summary.name))"
    }

    /*
     * Taking over. Whether this account is still the stand-in is asked of the list just synced, never of the page this was pressed
     * on. Somebody else's change first, or a manager who left meanwhile: read again and made again, three times at most.
     */
    public func takeOver(_ summary: GroupSummary) async throws -> RoleEnd {
        try await exclusive(summary.id) {
            do {
                return try await self.takeOverInTurn(summary)
            } catch let error as GroupsAPIError where error.isNotMember {
                _ = await self.removedInTurn(summary.id)
                return .wiped
            }
        }
    }

    /*
     * A take-over kept here without an answer, sent again as it was signed: what it came to, nil where none is kept. Everything
     * else the outbox holds for the family is left alone, since only somebody who manages it sends those (`resumeOutbox`).
     */
    public func resumeTakeover(_ summary: GroupSummary) async throws -> CallEnd? {
        let groupId = summary.id
        guard try !records.outboxList(userId: userId, groupId: groupId).isEmpty else { return nil }
        return try await exclusive(groupId) {
            do {
                return try await self.resumeTakeoverInTurn(summary, saysLater: true)
            } catch let error as GroupsAPIError where error.isNotMember {
                _ = await self.removedInTurn(groupId)
                return .wiped
            }
        }
    }

    private func resumeTakeoverInTurn(_ summary: GroupSummary, saysLater: Bool) async throws -> CallEnd? {
        let groupId = summary.id
        summaries[groupId] = summary
        families[groupId] = summary.name
        let waiting = try records.outboxList(userId: userId, groupId: groupId)
        // The family may not have been read yet since the app started, and a kept call opens only in an opened ledger.
        if !waiting.isEmpty { try await vault.prepareLedger() }
        for kept in waiting {
            let end = try await sendKept(groupId, outboxId: kept.outboxId, entry: kept.entry, only: .takeover, saysLater: saysLater)
            if end != .other { return end }
        }
        return nil
    }

    /* Whether this account manages the family now, by the server; without an answer, not known to. Not in it any more, or signed out, is thrown. */
    func managesNow(_ groupId: String) async throws -> Bool {
        let members: [GroupDetail.Member]
        do { members = try await api.group(groupId).members } catch {
            if Self.cause(of: error) == .session || error is CancellationError || (error as? GroupsAPIError)?.isNotMember == true { throw error }
            return false
        }
        return members.contains { $0.userId.lowercased() == userId.lowercased() && $0.state == "active" && $0.roles.contains("members") }
    }

    /* The list just synced says that this account manages the family already: what was asked for is so. */
    private struct ManagesAlready: Error {}

    private func takeOverInTurn(_ summary: GroupSummary) async throws -> RoleEnd {
        let groupId = summary.id
        // One that had landed is no word of who manages now: the list is.
        if let kept = try await resumeTakeoverInTurn(summary, saysLater: false), kept != .landed, let end = takeoverEnded(kept, groupId) { return end }
        for _ in 0 ..< 3 {
            let staged: Staged
            do {
                // It takes nobody's new keys, and needs no family key opened: a stand-in can do neither.
                staged = try await stageOver(summary, listsKeys: true) { view, revision, identities in
                    try await self.takeoverCall(groupId, view, revision, identities)
                }
            } catch is ManagesAlready {
                return .landed
            }
            switch staged {
            case .refused(let words): return .refused(words)
            case .unchanged: return .landed
            case .wiped: return .wiped
            case .waiting: return .waiting(ManageWords.earlierWaiting(summary.name))
            case .call(let call):
                let sent = try await sendKept(groupId, outboxId: call.outboxId, entry: call.entry, only: nil)
                if let end = takeoverEnded(sent, groupId) { return end }
            }
        }
        return .refused(ManageWords.keepsChanging(summary.name))
    }

    /* What a sent one came to; nil where the family moved meanwhile, and it is made again over that. */
    private func takeoverEnded(_ end: CallEnd, _ groupId: String) -> RoleEnd? {
        switch end {
        case .landed: return .landed
        case .wiped: return .wiped
        case .pending(let words): return .pending(words)
        case .stale: return nil
        case .refused(let words):
            if case .answered(let answer)? = refusals[groupId], answer.code == "members-changed" { return nil }
            return .refused(words)
        case .otherKeys, .other: return .refused("Nothing was changed.")
        }
    }

    private func takeoverCall(_ groupId: String, _ view: FamilyView, _ revision: UInt64, _ identities: [String: MemberIdentity]) async throws -> RosterCall {
        let me = userId.lowercased()
        if manages(view) { throw ManagesAlready() }
        guard view.standIn?.lowercased() == me else { throw StageRefused(words: TakeoverWords.notStandIn) }
        let unanswered = GroupsAPIError(status: 0, code: nil, message: FamilyWords.noAnswer)
        guard let served = identities[me], let identity = served.identity else { throw unanswered }
        // Who manages by the list but left, or whose account is gone: the family's new key isn't for them.
        let here = Set(try await api.group(groupId).members.filter { $0.state == "active" }.map { $0.userId.lowercased() })
        let left = view.members.filter { $0.roles.contains("members") }.map { $0.userId.lowercased() }.filter { !here.contains($0) }
        // Each other manager's key is the one their entry names: an earlier one where they replaced theirs since.
        let kems = identities.filter { $0.key != me }.compactMapValues { $0.listedKemPublicKey ?? $0.identity?.kemPublicKey }
        // This account's own earlier keys sign it, where the list still names those: replaced elsewhere, they are opened here first.
        var history: [IdentityEnvelope] = []
        let listed = view.members.first { $0.userId.lowercased() == me }?.commitment
        if listed == nil || listed != served.commitment {
            guard try await vault.servedIdentityKeys().kemPublicKey == identity.kemPublicKey else { throw unanswered }
            try await vault.prepareLedger()
            history = try await Auth.identityHistory(as: vault.session)
        }
        return try ledger.takeoverBody(me: try await vault.ownIdentities(), identity: try await vault.currentIdentityEnvelope(), groupId: groupId,
                                       expectedRevision: revision, kems: kems, left: left, links: served.links, history: history)
    }
}
