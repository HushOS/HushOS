import Foundation
import HushOSCore
import os

private let dueLog = Logger(subsystem: "com.hushos.app", category: "family")

/*
 * What route 3 says is due in a family, done by a manager's device (the web's lib/groups/removal.ts runDue, Android's
 * FamilyRemoval.runDue): the departed marked left with every folder's keys replaced, members' new keys taken into the
 * member list, folders owed new keys given them, and a previous top-folder key put again. Someone who left can open nothing new from the moment they leave (the server's);
 * until a manager's device has done this, the server takes no other change to the member list (409 `left-due`).
 */
extension FamilySync {
    /* What a manager's due work came to, for the screens. */
    public struct DueDone: Sendable, Equatable {
        /* Something landed: the family is read again. */
        public var changed = false
        /* The account turned out not to be in the family any more. */
        public var wiped = false
        /* Refusals, in words. What got no answer stays kept and says nothing. */
        public var said: [String] = []
        /* Something was refused, said or not. */
        public var refused = false
    }

    /* How long a family's checks leave what is still due after a pass that landed something or was refused. */
    static let dueRest: TimeInterval = 30

    /*
     * Whether a family check starts the due work now: something is due (`hasDue`), and no pass just landed something or was
     * refused here. A server that goes on naming what it took or refused never gets new keys signed at every check.
     */
    public func dueNow(_ view: FamilyView, _ detail: GroupDetail?) async -> Bool {
        if let at = dueSettled[view.groupId], (0 ..< Self.dueRest).contains(Self.clock().timeIntervalSince(at)) { return false }
        return await hasDue(view, detail)
    }

    /*
     * Whether a check found something for this device to do: `view` as it accepted it, `detail` as route 3 answered after.
     * A manager's only.
     */
    public func hasDue(_ view: FamilyView, _ detail: GroupDetail?) async -> Bool {
        guard manages(view) else { return false }
        if !Self.gone(detail?.due).isEmpty || !(detail?.due?.keyChanges ?? []).isEmpty || !newKeysDue(view.groupId, detail?.due).isEmpty { return true }
        if view.areas.contains(where: { repair(groupId: view.groupId, $0) != nil }) { return true }
        // Somebody's keys the list doesn't name yet go first: theirs come with the rest, or wait for Continue.
        guard Self.changedKeys(detail?.due).isEmpty else { return false }
        return (try? await largerKeyDue(view)) == true
    }

    /*
     * The due work, in the family's turn. Changes kept here go first, as they were signed: one of them may be this very
     * work, stopped before its answer. Each step reads route 3 again, since the one before may have cleared it. Whoever
     * else did it meanwhile did it: nothing is said.
     *
     * A removal confirmed on this phone comes before the keys of whoever it is about: with new ones waiting, it goes on first
     * (how it ended is kept to be said), and as long as it waits, nothing here takes them in. A folder's own key change waits
     * for members' new keys: it goes to the keys the member list names.
     */
    public func runDue(_ summary: GroupSummary) async throws -> DueDone {
        try await exclusive(summary.id) {
            do {
                return try await self.dueInTurn(summary)
            } catch let error as GroupsAPIError where error.isNotMember {
                _ = await self.removedInTurn(summary.id)
                return DueDone(wiped: true)
            }
        }
    }

    private func dueInTurn(_ summary: GroupSummary) async throws -> DueDone {
        var landed = DueDone()
        let done: DueDone
        do {
            done = try await dueSteps(summary, &landed)
        } catch {
            // What landed before it shows all the same; the rest goes on at the next check.
            guard landed.changed, !endsSession(error), !ErrorWords.isCancellation(error), (error as? GroupsAPIError)?.isNotMember != true else { throw error }
            done = landed
        }
        if done.changed || done.refused { dueSettled[summary.id] = Self.clock() }
        return done
    }

    /* `done` as it goes: what landed is known also where a later step throws. */
    private func dueSteps(_ summary: GroupSummary, _ done: inout DueDone) async throws -> DueDone {
        let groupId = summary.id
        summaries[groupId] = summary
        families[groupId] = summary.name
        var overtaken: Set<String> = []
        for kept in try records.outboxList(userId: userId, groupId: groupId) {
            switch try await sendKept(groupId, outboxId: kept.outboxId, entry: kept.entry, only: nil, saysLater: true) {
            case .landed: done.changed = true
            case .stale: overtaken.insert(kept.outboxId.lowercased())
            case .wiped: return DueDone(wiped: true)
            default: break
            }
        }
        // Nothing is signed over a change still kept: the next check goes on.
        guard try records.outboxList(userId: userId, groupId: groupId).isEmpty else { return done }
        let detail = try await api.group(groupId)
        // Nobody who doesn't manage the family is told who left and whose keys are other ones, and the rest is a manager's.
        guard detail.due?.whole == true else { return done }
        if try !removing(groupId).isDisjoint(with: Self.changedKeys(detail.due)) {
            let names = Dictionary(detail.members.map { ($0.userId.lowercased(), FamilyLines.firstName($0.name)) }, uniquingKeysWith: { a, _ in a })
            let ends = try await continueRemovals(groupId, names: names)
            if ends.values.contains(.wiped) { return DueDone(wiped: true) }
            if !ends.isEmpty { done.changed = true }
        }
        if !Self.gone(try await api.managersDue(groupId)).isEmpty {
            let marked: CallEnd?
            do { marked = try await finishDepartures(groupId) } catch is RemovalFirst { return done }
            switch marked {
            case nil, .landed?: done.changed = true
            case .refused(let words)?:
                done.refused = true
                // One that waits for somebody's Continue isn't said: the page offers it, and until then the server takes no
                // other member list.
                if case .continueFirst? = refusals[groupId] { return done }
                // A change kept here that the leaving held up is already told to be made again: one notice, not two. The
                // refusal is said at a later check, if it stands.
                if try !records.unsaidList(userId: userId).contains(where: { overtaken.contains($0.end.outboxId) }) { done.said.append(words) }
            case .wiped?: return DueDone(wiped: true)
            default: return done
            }
        }
        let owing = try await api.managersDue(groupId)
        let calls = newKeysCalls(groupId, owing)
        // Nothing to make a call of, and somebody's keys not looked at: whether Continue is for them is found here.
        if calls.isEmpty, !newKeysDue(groupId, owing).isEmpty, try await !lookForUnlinked(groupId) { return done }
        if let stop = try await takeNewKeys(summary, calls, &done) { return stop }
        for workspaceId in try await api.managersDue(groupId).keyChanges where FamilyRecords.valid(workspaceId.lowercased()) {
            switch try await replaceKeysInTurn(summary, workspaceId: workspaceId.lowercased()) {
            case .landed: done.changed = true
            case .refused(let words):
                done.refused = true
                done.said.append(words)
            case .wiped: return DueDone(wiped: true)
            default: return done
            }
        }
        guard case .accepted(let view)? = await syncInTurn(groupId) else { return done }
        for area in view.areas {
            guard let (rotationId, envelope) = repair(groupId: groupId, area) else { continue }
            do {
                try await api.putPreviousRoot(groupId, workspaceId: area.workspaceId, rotationId: rotationId, envelope: envelope)
            } catch {
                // One folder's: the others go on, and what landed before it is still told. The next check tries again.
                if (error as? GroupsAPIError)?.isNotMember == true || endsSession(error) || ErrorWords.isCancellation(error) { throw error }
                dueLog.error("A folder's previous key wasn't put again: \(String(describing: error), privacy: .private)")
                if !Self.unanswered(error) { done.refused = true }
            }
        }
        // Last: a key change or a list still owed goes first, and whoever waits for Continue holds it.
        guard try await largerKeyDue(view) else { return done }
        let due = try await api.managersDue(groupId)
        guard Self.gone(due).isEmpty, Self.changedKeys(due).isEmpty, due.keyChanges.isEmpty else { return done }
        switch try await takeLargerKey(view) {
        case .landed: done.changed = true
        // Nobody asked for it, so nothing is said: it only rests like any refusal, never a new key at every check.
        case .refused: done.refused = true
        case .waits: break
        }
        return done
    }

    /*
     * Whether this account manages the family with version 3 keys on the member list and the family's own key isn't one: then
     * it changes. Not while a folder's key change is running.
     */
    func largerKeyDue(_ view: FamilyView) async throws -> Bool {
        guard !view.areas.contains(where: \.rotating) else { return false }
        return ledger.largerKeyWaits(me: try await vault.ownIdentities(), groupId: view.groupId)
    }

    /*
     * The family key's own change to the larger size (route 10, the web's takeLargerKey), once this account is on the member
     * list with version 3 keys, which the core judges from the list. Managers still on version 2 get it under the keys they
     * have. No member list is written and no folder gets a new key. Nothing is kept of the call either: where it landed, this
     * account's own seal came with it, whether or not the answer did, and where another manager's came first (`stale`, or a
     * seal of a later key than this list's), the next sync takes theirs and none is due any more.
     */
    private enum LargerKey { case landed, refused, waits }

    private func takeLargerKey(_ view: FamilyView) async throws -> LargerKey {
        let groupId = view.groupId
        guard try await largerKeyDue(view), try records.outboxList(userId: userId, groupId: groupId).isEmpty else { return .waits }
        let identities = try await fetchIdentities(groupId)
        let head = try await api.head(groupId)
        guard let revision = head.revision, head.version == view.rosterVersion, head.groupKeyVersion == view.groupKeyVersion else { return .waits }
        switch try await openGroupKey(groupId, identities: identities) {
        case .opened: break
        case .later:
            await syncInTurn(groupId)
            return .waits
        case .refused: return .waits
        }
        // The settings as they are now, as before every call: the sync's may be the copy of a moment ago.
        _ = try await vault.familyPin(groupId)
        guard let body = try ledger.largerKeyBody(me: try await vault.ownIdentities(), identity: try await vault.currentIdentityEnvelope(),
                                                  groupId: groupId, expectedRevision: revision, kems: Self.kems(identities)) else { return .waits }
        let answer = try await api.postSuccession(groupId, body: body)
        if answer.status == 404, answer.code == "not-member" { throw GroupsAPIError(status: 404, code: "not-member", message: ManageWords.call(answer, family: familyName(groupId))) }
        await syncInTurn(groupId)
        return (200 ..< 300).contains(answer.status) ? .landed : answer.status == 0 ? .waits : .refused
    }

    /*
     * Everyone who left marked left on the next member list (route 7), every live folder's keys replaced in the same call,
     * with the succession when one of them managed the family. Members' new keys are taken in on the same list, so everyone
     * who stays gets the folders' new keys under the keys they have. Nil once nobody is due any more, whoever did it: another
     * manager's change landing first is read again and, if someone is still due, built over. Otherwise what it stopped at.
     * Runs in the family's turn. `check` hears each call before it is kept. `landed` at once when a list did, with nothing asked
     * after it; for a removal, when one that marks `person` left did. Throws `RemovalFirst` where the list would take
     * in the keys of someone a removal kept here is about.
     */
    func finishDepartures(_ groupId: String, of person: String? = nil, check: ((StagedCall) throws -> Void)? = nil) async throws -> CallEnd? {
        guard let summary = summaries[groupId] else { return .refused(ManageWords.couldntCheck(families[groupId] ?? "this family")) }
        finishing.insert(groupId)
        defer { finishing.remove(groupId) }
        for _ in 0 ..< 3 {
            let gone = Self.gone(try await api.managersDue(groupId))
            if gone.isEmpty { return nil }
            var waitsForContinue = false
            let staged = try await stageOver(summary, listsKeys: true, check: check) { view, revision, identities in
                guard self.manages(view) else { throw StageRefused(words: PolicyWords.managersOnly) }
                let call = try await self.newKeysCall(groupId, view, revision, identities, some: nil, left: gone)
                if case .needsCheck(let people) = call {
                    let ask = try await self.asksFirst(groupId, people)
                    waitsForContinue = true
                    throw ask
                }
                return call
            }
            switch staged {
            case .wiped: return .wiped
            case .unchanged: continue
            case .waiting: return .pending(ManageWords.earlierWaiting(summary.name))
            case .refused(let words):
                // Refused because someone else marked them left since: done, and nothing to say.
                if Self.gone(try await api.managersDue(groupId)) == gone {
                    if waitsForContinue { refusals[groupId] = .continueFirst }
                    return .refused(words)
                }
            case .call(let call):
                switch try await sendKept(groupId, outboxId: call.outboxId, entry: call.entry, only: nil) {
                case .landed:
                    if person.map(gone.contains) ?? true { return .landed }
                case .stale: continue
                case .pending(let words): return .pending(words)
                case .refused(let words):
                    if Self.gone(try await api.managersDue(groupId)) == gone { return .refused(words) }
                case .wiped: return .wiped
                case .otherKeys, .other: return .refused(ManageWords.keepsChanging(summary.name))
                }
            }
        }
        if Self.gone(try await api.managersDue(groupId)).isEmpty { return nil }
        refusals[groupId] = .notYet
        return .refused(ManageWords.keepsChanging(summary.name))
    }

    /*
     * Members' new keys (route 7, the web's foldIn), those of each of `calls` in one, each taken only where the member's own signed link leads
     * from the keys the member list names; the same call has the family's key for the managers among them. One that didn't
     * land ends them. What the due work stops at, else nil. `check` hears each call before it is kept.
     */
    func takeNewKeys(_ summary: GroupSummary, _ calls: [NewKeys], _ done: inout DueDone, check: ((StagedCall) throws -> Void)? = nil) async throws -> DueDone? {
        for some in calls {
            switch try await takeNewKeys(summary, of: some, check: check) {
            case .landed: done.changed = true
            // With somebody owed a folder's key, it stopped this account's own as well, which sign the next.
            case .unlinked where !some.owed.isEmpty: return nil
            case .unlinked, .unchanged: continue
            case .wiped: return DueDone(wiped: true)
            case .waiting: return done
            case .overtaken: return nil
            case .refused(let words):
                done.refused = true
                done.said.append(words)
                return nil
            }
        }
        return nil
    }

    /* What one call taking new keys came to; `unlinked`: no signed link leads to somebody's; `waiting`: a change is kept unanswered. */
    private enum TakenKeys { case landed, unlinked, unchanged, waiting, wiped, overtaken, refused(String) }

    private func takeNewKeys(_ summary: GroupSummary, of some: NewKeys, check: ((StagedCall) throws -> Void)? = nil) async throws -> TakenKeys {
        let groupId = summary.id
        var unlinked = false
        let staged = try await stageOver(summary, listsKeys: true, check: check) { view, revision, identities in
            // Continue takes in all of them at once or nobody, so all are offered it, owed a folder's key or not. A call made
            // without somebody who is owed one could never land, so none is.
            let waiting = self.accountsChanged(groupId)
            let call = some.owed.isDisjoint(with: waiting) ? try await self.newKeysCall(groupId, view, revision, identities, some: some.people, left: [])
                : RosterCall.needsCheck(userIds: waiting.sorted())
            if case .needsCheck = call { unlinked = true }
            return call
        }
        if unlinked { return .unlinked }
        switch staged {
        case .wiped: return .wiped
        // Everyone's keys are the listed ones by now: another manager's phone took them.
        case .unchanged: return .unchanged
        case .waiting: return .waiting
        case .refused(let words): return .refused(words)
        case .call(let call):
            switch try await sendKept(groupId, outboxId: call.outboxId, entry: call.entry, only: nil) {
            case .landed: return .landed
            case .wiped: return .wiped
            case .refused(let words): return .refused(words)
            case .stale, .otherKeys, .other: return .overtaken
            case .pending: return .waiting
            }
        }
    }

    /* `again`: the list there is by now is another one than the calls were made for. */
    enum ListingStop { case waiting, wiped, again }

    /*
     * The new keys of `calls` on the list before another change goes over it, in its turn (the web's listNewKeys): a folder's
     * key and the family's are sealed to the keys an entry names, and this account signs with those. Whoever no signed link
     * reaches stays as they are, and a refused call leaves the change to fail or go through over the list there is; one kept
     * unanswered holds it, and one another change got ahead of is worked out anew.
     */
    func listNewKeys(_ summary: GroupSummary, _ calls: [NewKeys]) async throws -> ListingStop? {
        for some in calls {
            switch try await takeNewKeys(summary, of: some) {
            case .unlinked where !some.owed.isEmpty: return nil
            case .landed, .unlinked, .unchanged: continue
            case .waiting: return .waiting
            case .wiped: return .wiped
            // A leaving the call met, finished in its place, may be the one kept.
            case .overtaken: return try records.outboxList(userId: userId, groupId: summary.id).isEmpty ? .again : .waiting
            case .refused: return try records.outboxList(userId: userId, groupId: summary.id).isEmpty ? nil : .waiting
            }
        }
        return nil
    }

    /* The most people whose new keys one call takes: each is owed every folder's key in it (256 grants a call, 50 folders at most), as on the web. */
    private static let newKeysPerCall = 5

    /*
     * Whose new keys each call takes: this account's own in the first, since a later one is signed with the keys that one
     * names, and with it whoever is `owed` a folder's key. The server takes no member list while one is owed to somebody the
     * call has none for, and it can be sealed to the listed keys alone.
     */
    static func newKeysCalls(_ due: [String], owed: Set<String> = [], me: String) -> [[String]] {
        let first = due.filter { $0 == me } + due.filter { $0 != me && owed.contains($0) }
        let ordered = first + due.filter { $0 != me && !owed.contains($0) }
        guard !ordered.isEmpty else { return [] }
        let head = min(max(newKeysPerCall, first.count), ordered.count)
        return [Array(ordered[..<head])]
            + stride(from: head, to: ordered.count, by: newKeysPerCall).map { Array(ordered[$0..<min($0 + newKeysPerCall, ordered.count)]) }
    }

    /*
     * The calls that take the new keys route 3 names, or `only` those of some and of whoever has to go with them. None while
     * a folder's key is owed to somebody whose new keys can't be taken here (Continue, or a removal, comes first), or
     * everyone's have to go at once and somebody's can't: the server would take none of them.
     */
    func newKeysCalls(_ groupId: String, _ due: GroupDetail.Due, only: Set<String>? = nil) -> [NewKeys] {
        let taken = newKeysDue(groupId, due)
        let owed = Set((due.grants ?? []).map { $0.userId.lowercased() })
        let changed = Set(Self.changedKeys(due))
        guard (allAtOnce(groupId, due) ? changed : owed.intersection(changed)).isSubset(of: taken) else { return [] }
        return Self.newKeysCalls(taken.filter { only?.contains($0) ?? true || owed.contains($0) }, owed: owed, me: userId.lowercased())
            .map { NewKeys(people: $0, owed: owed.intersection($0)) }
    }

    /*
     * Whoever is owed a folder's key and has new keys the member list doesn't name, where `call` neither brings it nor
     * replaces or deletes the folder: the server takes no such list, and nobody can be given the key before the list
     * names theirs, so it would be kept here for good.
     */
    static func keepsWaiting(_ due: GroupDetail.Due, _ call: StagedCall) -> Set<String> {
        let changed = Set(changedKeys(due))
        let sent = (try? JSONSerialization.jsonObject(with: Data(call.body.utf8)) as? [String: Any]) ?? [:]
        func rows(_ key: String) -> [[String: Any]] { sent[key] as? [[String: Any]] ?? [] }
        func id(_ row: [String: Any], _ key: String) -> String { (row[key] as? String ?? "").lowercased() }
        let brought = Set(rows("grants").map { id($0, "workspaceId") + ":" + id($0, "granteeUserId") })
        var settled = Set((rows("rotations") + [sent["rotation"] as? [String: Any]].compactMap { $0 }).map { id($0, "workspaceId") })
        if case .delete(let workspaceId) = call.route { settled.insert(workspaceId.lowercased()) }
        return Set((due.grants ?? []).filter { !settled.contains($0.workspaceId.lowercased()) && !brought.contains($0.workspaceId.lowercased() + ":" + $0.userId.lowercased()) }
            .map { $0.userId.lowercased() }).intersection(changed)
    }

    /*
     * Who holds up this account's own new keys: somebody owed a folder's key goes on that list with them, and only Continue
     * takes theirs in. Until then it can sign no member list or invitation, since the list names its keys from before.
     */
    func heldUpBy(_ groupId: String, _ due: GroupDetail.Due) -> [String] {
        guard Self.changedKeys(due).contains(userId.lowercased()) else { return [] }
        return accountsChanged(groupId, due, of: Set((due.grants ?? []).map { $0.userId.lowercased() }))
    }

    /* Of `people`, whom only Continue takes in; of the whole family where everyone's new keys go at once. */
    func accountsChanged(_ groupId: String, _ due: GroupDetail.Due, of people: Set<String>) -> [String] {
        accountsChanged(groupId).intersection(allAtOnce(groupId, due) ? Set(Self.changedKeys(due)) : people).sorted()
    }

    /*
     * Whether the first list takes everyone's new keys: this account's own, and those of whoever is owed a folder's key, go
     * on it together, and one call has too few grants for all of theirs (newKeysCall).
     */
    func allAtOnce(_ groupId: String, _ due: GroupDetail.Due) -> Bool {
        let owed = Set((due.grants ?? []).map { $0.userId.lowercased() })
        return tooMany(groupId, Self.changedKeys(due).filter { $0 == userId.lowercased() || owed.contains($0) }.count)
    }

    private func tooMany(_ groupId: String, _ people: Int) -> Bool { people * liveAreas(groupId).count > grantsPerCall }

    /* One call's: whose new keys it takes, and whoever of them is owed a folder's key, which it has to bring. */
    struct NewKeys: Sendable {
        let people: [String]
        var owed: Set<String> = []
    }

    /*
     * The call that takes the new keys of `some`, or of everyone who stays, into the member list, `continued` of them over this
     * account's own pin of the keys served where no link leads there (Continue), and marks `left` on it.
     */
    private func newKeysCall(_ groupId: String, _ view: FamilyView, _ revision: UInt64, _ identities: [String: MemberIdentity],
                             some: [String]?, continued: [String] = [], left: [String]) async throws -> RosterCall {
        let kems = Self.kems(identities)
        // More people than a call has grants for over every folder: everyone's new keys at once, and a new key for each
        // folder. Its grants that don't fit go after it, which a present key's can't.
        let tooMany = tooMany(groupId, some?.count ?? 0)
        return try await takingKeys(groupId, view, identities, going: left, some: tooMany ? nil : some, continued: continued) { members, history in
            if members.isEmpty, !left.isEmpty {
                return try self.ledger.markLeftBody(me: try await self.vault.ownIdentities(), identity: try await self.vault.currentIdentityEnvelope(),
                                                    groupId: groupId, expectedRevision: revision, userIds: left, rotations: try await self.liveRotations(groupId),
                                                    accountKeyVersion: try await self.vault.accountKeyVersion(), kems: kems)
            }
            return try self.ledger.newKeysBody(me: try await self.vault.ownIdentities(), identity: try await self.vault.currentIdentityEnvelope(), history: history,
                                        groupId: groupId, expectedRevision: revision, members: members, continued: continued, left: left,
                                        rotations: left.isEmpty && continued.isEmpty && !tooMany ? [] : try await self.liveRotations(groupId),
                                        accountKeyVersion: try await self.vault.accountKeyVersion(), kems: kems)
        }
    }

    /*
     * As `newKeysCall`, for whatever call takes them: `build` gets the members and this account's earlier identities.
     * `identities` is the one answer of route 6 the call is made from: whose keys are other ones than `view` names, those keys,
     * their signature and the ML-KEM keys are all of the same moment. Of whoever stays once `going` are off the list, `some`,
     * or by default everyone, since a list that gives the folders new keys needs them all, and `continued`. Someone asked for
     * and missing in it is no answer.
     */
    func takingKeys(_ groupId: String, _ view: FamilyView, _ identities: [String: MemberIdentity], going: [String], some: [String]? = nil,
                    continued: [String] = [], build: ([MemberKeys], [IdentityEnvelope]) async throws -> RosterCall) async throws -> RosterCall {
        let unanswered = GroupsAPIError(status: 0, code: nil, message: FamilyWords.noAnswer)
        let staying = view.members.filter { !going.contains($0.userId.lowercased()) }
        var wanted: Set<String>
        if let some {
            wanted = Set(some).intersection(staying.map { $0.userId.lowercased() })
        } else {
            wanted = Set(try staying.filter { member in
                guard let served = identities[member.userId.lowercased()], served.identity != nil else { throw unanswered }
                return member.commitment == nil || member.commitment != served.commitment
            }.map { $0.userId.lowercased() })
        }
        wanted.formUnion(Set(continued).intersection(staying.map { $0.userId.lowercased() }))
        let first = try removing(groupId).intersection(wanted)
        guard first.isEmpty else { throw RemovalFirst(people: first) }
        let members = try wanted.sorted().map { id in
            guard let keys = identities[id]?.memberKeys else { throw unanswered }
            return keys
        }
        // This account's own: the list names its earlier keys, which sign the one that takes the new ones. Replaced on
        // another device, they are opened here first, and the ledger with them: this phone may still hold the earlier ones.
        var history: [IdentityEnvelope] = []
        if wanted.contains(userId.lowercased()) {
            guard try await vault.servedIdentityKeys().kemPublicKey == identities[userId.lowercased()]?.identity?.kemPublicKey else { throw unanswered }
            try await vault.prepareLedger()
            history = try await Auth.identityHistory(as: vault.session)
        }
        return try await build(members, history)
    }

    /* What Continue on "Sam's account changed" came to; `lostRole`: whoever managed the family and doesn't now; `left`: who had left meanwhile. */
    public enum LetBackIn: Sendable, Equatable {
        case landed(lostRole: [FamilyMemberRef], left: [FamilyMemberRef])
        /* The list has their keys, and no answer to the read after it says who is on it. */
        case unconfirmed
        /* Saved here, or refused, with why. */
        case said(String)
        /* HushOS serves other keys by now than the ones checked: nothing moved, and Continue is still offered. */
        case otherKeys
        case wiped
    }

    /*
     * Continue on the family page (the web's continueMembers): the keys HushOS serves for each of `people` now become this
     * account's own pin of them, unless it has those already, checked or not; then one member list takes them back in over
     * those pins, every folder's keys replaced. Everyone else's new keys that a signed link leads to go on it too, and
     * whoever left. A manager keeps the family only over a checked pin (the core's rule). `trustMoved` once a pin did,
     * whatever the list comes to.
     *
     * `checked`: the pin They match just made of the only one of them. They come back over those keys and no others, and no pin moves.
     */
    public func letBackIn(_ summary: GroupSummary, _ people: [FamilyMemberRef], checked: ContactPin? = nil,
                          trustMoved: @Sendable () -> Void = {}) async throws -> LetBackIn {
        families[summary.id] = summary.name
        summaries[summary.id] = summary
        let back: [FamilyMemberRef]
        switch try await inTurn(summary.id, wiped: .stopped(.wiped), { try await self.comingBack(summary, people) }) {
        case .stopped(let end): return end
        case .people(let some): back = some
        }
        // Outside the family's turn: it saves the settings. A pin that can't be moved, in the settings and on this phone, stops all of it.
        var failed: [FailedLookup] = []
        let trust = await vault.signersGeneration
        do {
            if checked == nil {
                for person in back {
                    if let lookup = try await pinServed(person) { failed.append(lookup) }
                }
            }
        } catch {
            if await vault.signersGeneration != trust { trustMoved() }
            throw error
        }
        // Every pin written moves it.
        if await vault.signersGeneration != trust { trustMoved() }
        return try await inTurn(summary.id, wiped: .wiped) { [failed] in try await self.letBackInTurn(summary, people, failed: failed, checked: checked) }
    }

    /* A lookup that failed, with the commitment of the pin this account keeps of that person: nil for none. */
    struct FailedLookup: Sendable {
        let id: String
        let error: Error
        let pinned: String?
    }

    /* Whether a pin is of the keys served: both as key commitments, nil for none. */
    private static func fits(_ pinned: String?, _ served: String?) -> Bool { pinned != nil && pinned == served }

    /*
     * The failed lookup to say in place of the core's `refusal`: the one that left a pin which isn't of the keys `served` (the
     * reason the list was refused). Nil for any other refusal, which is said in its own words.
     */
    static func lookupToSay(_ refusal: String, _ failed: [FailedLookup], served: (String) -> String?) -> Error? {
        guard ManageWords.pinRefused.contains(refusal) else { return nil }
        return failed.first { !fits($0.pinned, served($0.id)) }?.error
    }

    /* HushOS serves other keys for them than the ones just checked. */
    private struct NotTheCheckedKeys: Error {}

    private func inTurn<T: Sendable>(_ groupId: String, wiped: T, _ work: @escaping @Sendable () async throws -> T) async throws -> T {
        try await exclusive(groupId) {
            do {
                return try await work()
            } catch let error as GroupsAPIError where error.isNotMember {
                _ = await self.removedInTurn(groupId)
                return wiped
            }
        }
    }

    private enum ComingBack: Sendable { case people([FamilyMemberRef]), stopped(LetBackIn) }

    /*
     * Whom Continue can let back in, looked at before anybody's pin moves, or what it says instead: only a manager's Continue
     * does, a removal waiting on this phone goes first, and whoever is out of the family keeps the pin this account has of
     * them. The turn after it looks again, for what changed meanwhile.
     */
    private func comingBack(_ summary: GroupSummary, _ people: [FamilyMemberRef]) async throws -> ComingBack {
        for _ in 0 ..< 4 {
            let state = await syncInTurn(summary.id)
            if state == .wiped { return .stopped(.wiped) }
            try lostSession(state)
            guard case .accepted(let view)? = state else { return .stopped(.said(Self.couldntCheck(summary, state))) }
            guard manages(view) else { return .stopped(.said(PolicyWords.managersOnly)) }
            let read = try await api.group(summary.id)
            // Who left is told for the very list accepted here: one marked left between the two reads would be in neither.
            guard read.head.flatMap({ UInt64(exactly: $0.version) }) == view.rosterVersion else { continue }
            let due = try read.managersDue()
            let here = Set(view.members.map { $0.userId.lowercased() }).subtracting(Self.gone(due))
            let back = people.filter { here.contains($0.userId.lowercased()) }
            // The list takes everybody's new keys, so a removal of anybody who has some stops it.
            let taken = Set(back.map { $0.userId.lowercased() }).union(Self.changedKeys(due))
            guard try removing(summary.id).isDisjoint(with: taken) else { return .stopped(.said(ManageWords.earlierWaiting(summary.name))) }
            return .people(back)
        }
        return .stopped(.said(ManageWords.keepsChanging(summary.name)))
    }

    private static func couldntCheck(_ summary: GroupSummary, _ state: FamilyState?) -> String {
        if case .failed(let words, _)? = state { return words }
        return ManageWords.couldntCheck(summary.name)
    }

    /*
     * The keys HushOS serves for `person` now as this account's own pin of them, unless it has those already, checked or not.
     * A lookup that failed comes back and the pin stays, unless this phone holds other keys for them than that pin names: that
     * is thrown, and so is whatever stops the pin's move.
     */
    private func pinServed(_ person: FamilyMemberRef) async throws -> FailedLookup? {
        let contact: Contact
        do {
            contact = try await Auth.lookupContact(email: person.email, as: vault.session)
            guard contact.userId.lowercased() == person.userId.lowercased() else { throw ContactError.changed }
        } catch {
            if endsSession(error) || ErrorWords.isCancellation(error) { throw error }
            let standing = try await vault.guardedStandings()[person.userId.lowercased()]
            if standing?.changed == true { throw error }
            return FailedLookup(id: person.userId.lowercased(), error: error, pinned: standing?.pin.commitment)
        }
        let found = try await vault.standingWith(contact)
        if found.changed {
            _ = try await vault.continueWith(AccountChange(contactId: found.contact.userId, name: person.name, email: person.email))
        } else if found.pinned == nil,
                  case .changed(let change) = try await vault.addContact(email: person.email, writer: person.userId, firstSeen: "family") {
            _ = try await vault.continueWith(change)
        }
        return nil
    }

    private func letBackInTurn(_ summary: GroupSummary, _ people: [FamilyMemberRef], failed: [FailedLookup], checked: ContactPin?) async throws -> LetBackIn {
        let groupId = summary.id
        let ids = people.map { $0.userId.lowercased() }
        for _ in 0 ..< 3 {
            if case .accepted(let view)? = await syncInTurn(groupId), !manages(view) { return .said(PolicyWords.managersOnly) }
            let left = Self.gone(try await api.managersDue(groupId))
            var managed: Set<String> = []
            let staged: Staged
            do {
                staged = try await stageOver(summary, listsKeys: true) { view, revision, identities in
                    managed = Self.managers(view)
                    if let checked, case let id = checked.userId.lowercased(), !left.contains(id), view.members.contains(where: { $0.userId.lowercased() == id }),
                       identities[id]?.identity != nil, !Self.fits(checked.commitment, identities[id]?.commitment) { throw NotTheCheckedKeys() }
                    let call: RosterCall
                    do {
                        call = try await self.newKeysCall(groupId, view, revision, identities, some: nil, continued: ids, left: left)
                    } catch let refused as CoreError {
                        guard let why = Self.lookupToSay(FamilyWords.message(of: refused), failed, served: { identities[$0]?.commitment }) else { throw refused }
                        throw StageRefused(words: FamilyWords.error(why))
                    }
                    if case .needsCheck(let others) = call { throw try await self.asksFirst(groupId, others) }
                    return call
                }
            } catch is RemovalFirst {
                return .said(ManageWords.earlierWaiting(summary.name))
            } catch is NotTheCheckedKeys {
                return .otherKeys
            }
            // Said by the list as it is then, and by nothing else: another manager may have changed it meanwhile.
            func landed() async -> LetBackIn {
                for id in ids { unlinkedKeys[groupId]?.removeValue(forKey: id) }
                let state = await syncInTurn(groupId)
                if state == .wiped { return .wiped }
                guard case .accepted(let view)? = state else { return .unconfirmed }
                let active = Set(view.members.map { $0.userId.lowercased() })
                let lost = managed.subtracting(Self.managers(view)).intersection(active)
                return .landed(lostRole: people.filter { lost.contains($0.userId.lowercased()) }, left: people.filter { !active.contains($0.userId.lowercased()) })
            }
            switch staged {
            case .wiped: return .wiped
            case .waiting: return .said(ManageWords.earlierWaiting(summary.name))
            case .refused(let words): return .said(words)
            // Nobody's keys are other ones than the list names by now.
            case .unchanged: return await landed()
            case .call(let call):
                switch try await sendKept(groupId, outboxId: call.outboxId, entry: call.entry, only: nil) {
                case .landed: return await landed()
                case .stale, .otherKeys, .other: continue
                case .pending(let words): return .said("Saved on this device. \(words)")
                case .refused(let words): return .said(words)
                case .wiped: return .wiped
                }
            }
        }
        return .said(ManageWords.keepsChanging(summary.name))
    }

    private static func managers(_ view: FamilyView) -> Set<String> {
        Set(view.members.filter { $0.roles.contains("members") }.map { $0.userId.lowercased() })
    }

    /*
     * Members whose account changed with no signed link from the keys the member list names: the page offers Continue. Not
     * somebody a removal kept here is about, which goes first, and nobody while the kept removals can't be read.
     */
    public func accountsChanged(_ groupId: String) -> Set<String> {
        guard let waiting = unlinkedKeys[groupId], let removing = try? removing(groupId) else { return [] }
        return Set(waiting.keys).subtracting(removing)
    }

    /*
     * The members whose new keys this phone can take in by itself: route 3's `due.foldIn`, less whoever a removal kept here is
     * about, and those it found no signed link for. Those wait for a manager's Continue (letBackIn), and are forgotten here
     * once the server no longer names them, or the member list has another entry for them. None while the kept removals can't
     * be read.
     */
    func newKeysDue(_ groupId: String, _ due: GroupDetail.Due?) -> [String] {
        let changed = Self.changedKeys(due)
        if let unlinked = unlinkedKeys[groupId] {
            let members = acceptedChain(groupId)?.roster().members ?? []
            let listed: [String: String?] = Dictionary(members.map { ($0.userId.lowercased(), Self.commitment(of: $0)) }, uniquingKeysWith: { a, _ in a })
            unlinkedKeys[groupId] = unlinked.filter { id, entry in changed.contains(id) && listed[id] == .some(entry) }
        }
        guard let removing = try? removing(groupId) else { return [] }
        return changed.filter { unlinkedKeys[groupId]?[$0] == nil && !removing.contains($0) }
    }

    /*
     * The one place that works out whom Continue is for (the web's offerContinue): it takes in everybody in the family whose
     * present keys no signed link leads to, or nobody, so whoever finds that a change waits for it has all of them looked for
     * here, from the list and the keys that change is made from. They replace whoever was found before, each with the entry
     * `view` has for them. Somebody a removal kept here is about is among them, and offered once it ends (accountsChanged).
     */
    func lookForUnlinked(_ groupId: String, _ view: FamilyView, _ identities: [String: MemberIdentity]) throws {
        let changed = view.members.filter { member in
            let served = identities[member.userId.lowercased()]
            return served?.identity != nil && (member.commitment == nil || member.commitment != served?.commitment)
        }
        var found: [String: String?] = [:]
        if !changed.isEmpty {
            let unlinked = Set(try ledger.unlinkedMembers(groupId: groupId, members: changed.compactMap { identities[$0.userId.lowercased()]?.memberKeys }).map { $0.lowercased() })
            for member in changed where unlinked.contains(member.userId.lowercased()) { found.updateValue(member.commitment, forKey: member.userId.lowercased()) }
        }
        unlinkedKeys[groupId] = found.isEmpty ? nil : found
    }

    /* The same where no call is made: the family and the keys read now. False where the family couldn't be read, and nothing was looked for. */
    func lookForUnlinked(_ groupId: String) async throws -> Bool {
        let state = await syncInTurn(groupId)
        try lostSession(state)
        guard case .accepted(let view)? = state else { return false }
        try lookForUnlinked(groupId, view, try await fetchIdentities(groupId))
        return true
    }

    /* Why nothing is signed: no link leads to these people's keys. The page offers Continue (stageOver looked for all of them), named when there is one (route 3's name). */
    func asksFirst(_ groupId: String, _ people: [String]) async throws -> StageRefused {
        StageRefused(words: try await changedWords(groupId, people))
    }

    func changedWords(_ groupId: String, _ people: [String]) async throws -> String {
        guard people.count == 1 else { return ManageWords.accountChanged(nil) }
        let name = try await api.group(groupId).members.first { $0.userId.lowercased() == people[0] }?.name
        return ManageWords.accountChanged(name.flatMap { shownName(name: $0) }.map(FamilyLines.firstName))
    }

    /* Whose keys aren't the ones the member list names, lowercase and in order. */
    static func changedKeys(_ due: GroupDetail.Due?) -> [String] {
        (due?.foldIn ?? []).map { $0.lowercased() }.filter(FamilyRecords.valid).sorted()
    }

    /* Every live folder gathered for new keys: what marking someone left and removing someone replace. */
    func liveRotations(_ groupId: String) async throws -> [AreaRotation] {
        var rotations: [AreaRotation] = []
        for workspaceId in liveAreas(groupId) { rotations.append(try await areaRotation(groupId, workspaceId: workspaceId)) }
        return rotations
    }

    /* Who left without the member list saying so yet, lowercase and in order. */
    static func gone(_ due: GroupDetail.Due?) -> [String] {
        (due?.markLeft ?? []).map { $0.lowercased() }.filter(FamilyRecords.valid).sorted()
    }

    func manages(_ view: FamilyView) -> Bool {
        view.members.contains { $0.userId.lowercased() == userId.lowercased() && $0.roles.contains("members") }
    }

    /*
     * The top folder's previous key to put again while its walk runs: one that doesn't open with the folder's key now, though
     * this phone held it itself, so a member given only the new key reads what the walk hasn't reached. The core decides,
     * never from a key a served envelope gave; nil for anything else.
     */
    private func repair(groupId: String, _ area: FamilyArea) -> (rotationId: String, envelope: Data)? {
        guard let rotationId = area.rotation?.id, let root = area.root, let previous = root.prevKeyEnvelope,
              case .repair(let envelope)? = try? ledger.previousRootRepair(
                groupId: groupId, workspaceId: area.workspaceId,
                root: PreviousRoot(nodeId: root.id, parentKeyEpoch: root.parentKeyEpoch, prevKeyEnvelope: try? base64urlDecode(value: previous),
                                   prevKeyEpoch: root.prevKeyEpoch, prevParentKeyEpoch: root.prevParentKeyEpoch)) else { return nil }
        return (rotationId, envelope)
    }
}
