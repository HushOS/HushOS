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
    public func dueNow(_ view: FamilyView, _ detail: GroupDetail?) -> Bool {
        if let at = dueSettled[view.groupId], (0 ..< Self.dueRest).contains(Self.clock().timeIntervalSince(at)) { return false }
        return hasDue(view, detail)
    }

    /*
     * Whether a check found something for this device to do: `view` as it accepted it, `detail` as route 3 answered after.
     * A manager's only.
     */
    public func hasDue(_ view: FamilyView, _ detail: GroupDetail?) -> Bool {
        guard manages(view) else { return false }
        if !Self.gone(detail?.due).isEmpty || !(detail?.due?.rotations ?? []).isEmpty || !newKeysDue(view.groupId, detail?.due).isEmpty { return true }
        return view.areas.contains { repair(groupId: view.groupId, $0) != nil }
    }

    /*
     * The due work, in the family's turn. Changes kept here go first, as they were signed: one of them may be this very
     * work, stopped before its answer. Each step reads route 3 again, since the one before may have cleared it. Whoever
     * else did it meanwhile did it: nothing is said.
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
        let done = try await dueSteps(summary)
        if done.changed || done.refused { dueSettled[summary.id] = Self.clock() }
        return done
    }

    private func dueSteps(_ summary: GroupSummary) async throws -> DueDone {
        let groupId = summary.id
        summaries[groupId] = summary
        families[groupId] = summary.name
        var done = DueDone()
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
        if !Self.gone(try await api.group(groupId).due).isEmpty {
            switch try await finishDepartures(groupId) {
            case nil: done.changed = true
            case .refused(let words)?:
                done.refused = true
                // A change kept here that the leaving held up is already told to be made again: one notice, not two. The
                // refusal is said at a later check, if it stands.
                if try !records.unsaidList(userId: userId).contains(where: { overtaken.contains($0.end.outboxId) }) { done.said.append(words) }
                // Someone's Continue goes before it, on the web: until then the server takes no other member list.
                if case .continueFirst? = refusals[groupId] { return done }
            case .wiped?: return DueDone(wiped: true)
            default: return done
            }
        }
        if let stop = try await takeNewKeys(summary, &done) { return stop }
        for workspaceId in try await api.group(groupId).due?.rotations ?? [] where FamilyRecords.valid(workspaceId.lowercased()) {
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
        return done
    }

    /*
     * Everyone who left marked left on the next member list (route 7), every live folder's keys replaced in the same call,
     * with the succession when one of them managed the family. Members' new keys are taken in on the same list, so everyone
     * who stays gets the folders' new keys under the keys they have. Nil once nobody is due any more, whoever did it: another
     * manager's change landing first is read again and, if someone is still due, built over. Otherwise what it stopped at.
     * Runs in the family's turn. `check` hears each call before it is kept.
     */
    func finishDepartures(_ groupId: String, check: ((StagedCall) throws -> Void)? = nil) async throws -> CallEnd? {
        guard let summary = summaries[groupId] else { return .refused(ManageWords.couldntCheck(families[groupId] ?? "this family")) }
        finishing.insert(groupId)
        defer { finishing.remove(groupId) }
        for _ in 0 ..< 3 {
            let detail = try await api.group(groupId)
            let gone = Self.gone(detail.due)
            if gone.isEmpty { return nil }
            let changed = Self.changedKeys(detail.due).filter { !gone.contains($0) }
            var managers: [String: String] = [:]
            var waitsForContinue = false
            let staged = try await stageCall(summary, check: check) { view, revision, kems in
                guard self.manages(view) else { throw StageRefused(words: PolicyWords.managersOnly) }
                if !changed.isEmpty {
                    let (call, sealAgain) = try await self.newKeysCall(groupId, view, revision, kems, changed: changed, left: gone)
                    if case .needsCheck(let people) = call {
                        let words = ManageWords.accountChanged(try await self.firstName(groupId, people))
                        waitsForContinue = true
                        throw StageRefused(words: words)
                    }
                    managers = sealAgain
                    return call
                }
                return try self.ledger.markLeftBody(me: try await self.vault.ownIdentities(), identity: try await self.vault.currentIdentityEnvelope(),
                                                    groupId: groupId, expectedRevision: revision, userIds: gone, rotations: try await self.liveRotations(groupId),
                                                    accountKeyVersion: try await self.vault.accountKeyVersion(), kems: kems)
            }
            switch staged {
            case .wiped: return .wiped
            case .unchanged: continue
            case .waiting: return .pending(ManageWords.earlierWaiting(summary.name))
            case .refused(let words):
                // Refused because someone else marked them left since: done, and nothing to say.
                if Self.gone(try await api.group(groupId).due) == gone {
                    if waitsForContinue { refusals[groupId] = .continueFirst }
                    return .refused(words)
                }
            case .call(let call):
                switch try await sendKept(groupId, outboxId: call.outboxId, entry: call.entry, only: nil) {
                case .landed: try await sealAgain(groupId, managers)
                case .stale: continue
                case .pending(let words): return .pending(words)
                case .refused(let words):
                    if Self.gone(try await api.group(groupId).due) == gone { return .refused(words) }
                case .wiped: return .wiped
                case .otherKeys, .other: return .refused(ManageWords.keepsChanging(summary.name))
                }
            }
        }
        if Self.gone(try await api.group(groupId).due).isEmpty { return nil }
        refusals[groupId] = .notYet
        return .refused(ManageWords.keepsChanging(summary.name))
    }

    /*
     * The new keys route 3 says are due (route 7, the web's foldIn), each taken only where the member's own signed link leads
     * from the keys the member list names, and the family's key then sealed again to the managers among them (route 9). A
     * call that didn't land ends them. What the due work stops at, else nil.
     */
    private func takeNewKeys(_ summary: GroupSummary, _ done: inout DueDone) async throws -> DueDone? {
        let groupId = summary.id
        for some in Self.newKeysCalls(newKeysDue(groupId, try await api.group(groupId).due), me: userId.lowercased()) {
            var unlinked: [String] = []
            var managers: [String: String] = [:]
            let staged = try await stageCall(summary) { view, revision, kems in
                let (call, sealAgain) = try await self.newKeysCall(groupId, view, revision, kems, changed: some, left: [])
                if case .needsCheck(let people) = call { unlinked = people }
                managers = sealAgain
                return call
            }
            if !unlinked.isEmpty {
                unlinkedKeys[groupId, default: []].formUnion(unlinked)
                continue
            }
            switch staged {
            case .wiped: return DueDone(wiped: true)
            // Everyone's keys are the listed ones by now: another manager's phone took them.
            case .unchanged: continue
            case .waiting: return done
            case .refused(let words):
                done.refused = true
                done.said.append(words)
                return nil
            case .call(let call):
                switch try await sendKept(groupId, outboxId: call.outboxId, entry: call.entry, only: nil) {
                case .landed:
                    done.changed = true
                    try await sealAgain(groupId, managers)
                case .wiped: return DueDone(wiped: true)
                case .refused(let words):
                    done.refused = true
                    done.said.append(words)
                    return nil
                case .stale, .otherKeys, .other: return nil
                case .pending: return done
                }
            }
        }
        return nil
    }

    /* The most people whose new keys one call takes: each is owed every folder's key in it (256 grants a call, 50 folders at most), as on the web. */
    private static let newKeysPerCall = 5

    /* Whose new keys each call takes: this account's own in the first, since a later one is signed with the keys that one names. */
    static func newKeysCalls(_ due: [String], me: String) -> [[String]] {
        let ordered = due.filter { $0 == me } + due.filter { $0 != me }
        return stride(from: 0, to: ordered.count, by: newKeysPerCall).map { Array(ordered[$0..<min($0 + newKeysPerCall, ordered.count)]) }
    }

    /*
     * The call that takes the new keys of `changed` into the member list, and marks `left` on it; with it the managers to seal
     * the family's key to once it landed, by their ML-KEM key: none when the call replaces that key for everyone.
     */
    private func newKeysCall(_ groupId: String, _ view: FamilyView, _ revision: UInt64, _ kems: [String: String],
                             changed: [String], left: [String]) async throws -> (RosterCall, [String: String]) {
        try await takingKeys(groupId, view, changed: changed) { members, history in
            try self.ledger.newKeysBody(me: try await self.vault.ownIdentities(), identity: try await self.vault.currentIdentityEnvelope(), history: history,
                                        groupId: groupId, expectedRevision: revision, members: members, left: left,
                                        rotations: left.isEmpty ? [] : try await self.liveRotations(groupId),
                                        accountKeyVersion: try await self.vault.accountKeyVersion(), kems: kems)
        }
    }

    /* As `newKeysCall`, for whatever call takes them: `build` gets the members as route 6 serves them, and this account's earlier identities. */
    func takingKeys(_ groupId: String, _ view: FamilyView, changed: [String],
                    build: ([MemberKeys], [IdentityEnvelope]) async throws -> RosterCall) async throws -> (RosterCall, [String: String]) {
        let wanted = Set(changed).intersection(view.members.map { $0.userId.lowercased() })
        let members = wanted.isEmpty ? [] : try await fetchIdentities(groupId).filter { wanted.contains($0.key) }.values.compactMap(\.memberKeys)
        // This account's own: the list names its earlier keys, which sign the one that takes the new ones. Replaced on
        // another device, they are opened here first, and the ledger with them: this phone may still hold the earlier ones.
        var history: [IdentityEnvelope] = []
        if wanted.contains(userId.lowercased()) {
            _ = try await vault.servedIdentityKeys()
            try await vault.prepareLedger()
            history = try await Auth.identityHistory(as: vault.session)
        }
        let call = try await build(members, history)
        return (call, Dictionary(members.map { ($0.userId, $0.identity.kemPublicKey) }, uniquingKeysWith: { a, _ in a }))
    }

    /*
     * Best effort, after a call that landed: a manager it didn't reach still opens the seal they had with their earlier
     * keys. Whatever stops it leaves that call landed; only a session that ended and a cancelled turn go on as they would.
     */
    func sealAgain(_ groupId: String, _ kems: [String: String]) async throws {
        guard !kems.isEmpty else { return }
        do {
            guard let seals = try ledger.keySealsBody(me: try await vault.ownIdentities(), identity: try await vault.currentIdentityEnvelope(),
                                                      groupId: groupId, userIds: Array(kems.keys), kems: kems) else { return }
            _ = try await api.putKeySeals(groupId, body: seals)
        } catch {
            if endsSession(error) || ErrorWords.isCancellation(error) { throw error }
            dueLog.error("The family's key wasn't sealed again: \(String(describing: error), privacy: .private)")
        }
    }

    /*
     * The members whose new keys this phone can take in: route 3's `due.foldIn`, less those it found no signed link for. Those
     * stay listed until a manager lets them back in on the web, and are forgotten here once the server no longer names them.
     */
    func newKeysDue(_ groupId: String, _ due: GroupDetail.Due?) -> [String] {
        let changed = Self.changedKeys(due)
        if let unlinked = unlinkedKeys[groupId] { unlinkedKeys[groupId] = unlinked.intersection(changed) }
        return changed.filter { unlinkedKeys[groupId]?.contains($0) != true }
    }

    /* The first name of the only one of `people`, as route 3 lists them. */
    func firstName(_ groupId: String, _ people: [String]) async throws -> String? {
        guard people.count == 1 else { return nil }
        let name = try await api.group(groupId).members.first { $0.userId.lowercased() == people[0] }?.name
        return name.map(FamilyLines.firstName)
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
