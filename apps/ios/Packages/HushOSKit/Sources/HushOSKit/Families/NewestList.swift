import Foundation
import os

/*
 * The newest list of families (route 2), whoever in the app asked for it: the screens, a join, the background pass. "I'm
 * here" goes by it (Here.swift), never by what a screen shows, since no family may be on screen at all.
 *
 * Newest is the one asked for last, by a counter: two can be asked for in one tick, and answers come in any order. After a
 * take-over was stopped, or news of one, no list asked for before says anything any more, whenever its answer comes.
 */
struct NewestList {
    struct Ask: Sendable {
        fileprivate let number: Int
        let at: ContinuousClock.Instant
    }

    struct List: Sendable {
        let groups: [GroupSummary]
        let ask: Ask
    }

    private var asked = 0
    private var outdated = 0
    private(set) var list: List?
    /* A refusal asked for after `list`: it stands until a list comes. */
    private(set) var refusal: (ask: Ask, why: any Error)?

    /* Before the request goes. */
    mutating func asks(at now: ContinuousClock.Instant) -> Ask {
        asked += 1
        return Ask(number: asked, at: now)
    }

    /* Its answer: true when it is the newest one now. */
    mutating func came(_ groups: [GroupSummary], to ask: Ask) -> Bool {
        guard ask.number > outdated, ask.number > list?.ask.number ?? 0 else { return false }
        list = List(groups: groups, ask: ask)
        if let refusal, refusal.ask.number < ask.number { self.refusal = nil }
        return true
    }

    /* Or a refusal, as what it was: true when it is the newest word now. No answer is none. */
    mutating func refused(_ why: any Error, to ask: Ask) -> Bool {
        guard ask.number > max(list?.ask.number ?? 0, refusal?.ask.number ?? 0) else { return false }
        refusal = (ask, why)
        return true
    }

    /* What the server last said, where that was asked for after `ask`: whatever `ask` ends with is over then. */
    func since(_ ask: Ask) -> Result<[GroupSummary], any Error>? {
        if let refusal, refusal.ask.number > ask.number { return .failure(refusal.why) }
        return list.flatMap { $0.ask.number > ask.number ? .success($0.groups) : nil }
    }

    mutating func outdate() {
        outdated = asked
        list = nil
    }
}

/* The one listener for new lists and finished checks. */
public final class FamilyLooks: Sendable {
    private let listener = OSAllocatedUnfairLock(initialState: (@Sendable () -> Void)?.none)

    public func listen(_ listener: (@Sendable () -> Void)?) { self.listener.withLock { $0 = listener } }

    func told() { listener.withLock { $0 }?() }
}

extension FamilySync: HereFamilies {
    var newestList: NewestList.List? { lists.list }

    /*
     * From the family's last check here. One this phone refuses, or was shown differently, is no doubt about the keys. The
     * check's own word (`ownEntryWrong`) can't be used: it is also said of an entry of long ago, and of one that went back to
     * an earlier identity of this account's.
     */
    public func ownKeys(_ groupId: String) async -> OwnKeys {
        switch lastStates[groupId] {
        case .fork, .failed(_, .refusal): return .held
        default: break
        }
        guard let chain = acceptedChain(groupId), let own = try? await vault.ownIdentities() else { return .unknown }
        let roster = chain.roster()
        let entries = own.identities.map { rosterOwnEntry(roster: roster, userId: own.userId, me: $0) }
        if entries.contains(.ok) { return .held }
        return entries.contains(.wrong) ? .none : .unknown
    }

    /* From the menu or by itself (Here): once it is answered, no list asked for before says anything of a take-over. */
    @discardableResult
    public func stopTakeover(_ groupId: String) async throws -> Bool {
        let stopped = try await api.stopTakeover(groupId)
        outdateLists()
        return stopped
    }

    func outdateLists() { lists.outdate() }
}
