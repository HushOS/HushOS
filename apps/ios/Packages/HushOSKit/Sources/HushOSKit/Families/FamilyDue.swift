import Foundation
import HushOSCore
import os

private let dueLog = Logger(subsystem: "com.hushos.app", category: "family")

/*
 * What route 3 says is due in a family, done by a manager's device (the web's lib/groups/removal.ts runDue, Android's
 * FamilyRemoval.runDue): the departed marked left with every folder's keys replaced, folders owed new keys given them, and
 * a previous top-folder key put again. Someone who left can open nothing new from the moment they leave (the server's);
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
        if !Self.gone(detail?.due).isEmpty || !(detail?.due?.rotations ?? []).isEmpty { return true }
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
            case .wiped?: return DueDone(wiped: true)
            default: return done
            }
        }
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
     * with the succession when one of them managed the family. Nil once nobody is due any more, whoever did it: another
     * manager's change landing first is read again and, if someone is still due, built over. Otherwise what it stopped at.
     * Runs in the family's turn. `check` hears each call before it is kept.
     */
    func finishDepartures(_ groupId: String, check: ((StagedCall) throws -> Void)? = nil) async throws -> CallEnd? {
        guard let summary = summaries[groupId] else { return .refused(ManageWords.couldntCheck(families[groupId] ?? "this family")) }
        finishing.insert(groupId)
        defer { finishing.remove(groupId) }
        for _ in 0 ..< 3 {
            let gone = Self.gone(try await api.group(groupId).due)
            if gone.isEmpty { return nil }
            let staged = try await stageCall(summary, check: check) { view, revision, kems in
                guard self.manages(view) else { throw StageRefused(words: PolicyWords.managersOnly) }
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
                if Self.gone(try await api.group(groupId).due) == gone { return .refused(words) }
            case .call(let call):
                switch try await sendKept(groupId, outboxId: call.outboxId, entry: call.entry, only: nil) {
                case .landed, .stale: continue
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
