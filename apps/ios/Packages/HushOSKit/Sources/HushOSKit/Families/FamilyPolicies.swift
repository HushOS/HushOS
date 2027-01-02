import Foundation
import HushOSCore

/*
 * The family's settings (docs/family-sharing-design.md 1): Sharing, Off, Managers or Everyone,
 * signed into the member list. A change is a roster call the core signs (`policies_body`) and
 * sends to route 7, through the one staging gate and the outbox as a role change is (stageCall,
 * sendKept): kept before it is sent, sent again as the same bytes on no answer, signed again
 * over another manager's win. Only a manager (`members`) may change it, and nobody here while the
 * member list carries a setting this build doesn't know. Narrowing it ends, on the server, the
 * shares and links it no longer allows; the screen asks first.
 */

/* A settings change asked of someone who doesn't manage the family, or over settings this build can't read. */
public enum PolicyWords {
    public static let managersOnly = "Only the family’s managers can change this."
}

extension FamilySync {
    /* Who may share from the family's folders: `policy` signed into the next member list. */
    public func changeSharing(_ summary: GroupSummary, to policy: SharingPolicy) async throws -> RoleEnd {
        try await changePolicies(summary) { $0.sharing == policy ? nil : ["sharing": sharingPolicyValue(policy: policy)] }
    }

    /*
     * A settings change: `changes` says what, asked of the very list it is signed over, each time it is made. Nil: so
     * already (by another manager, or this change landed before its answer was lost). `StageRefused` refuses it in its words.
     */
    func changePolicies(_ summary: GroupSummary, _ changes: @escaping @Sendable (FamilyView) throws -> [String: String]?) async throws -> RoleEnd {
        try await exclusive(summary.id) { try await self.changePoliciesInTurn(summary, changes) }
    }

    private struct AlreadySet: Error {}

    private func changePoliciesInTurn(_ summary: GroupSummary, _ changes: @escaping @Sendable (FamilyView) throws -> [String: String]?) async throws -> RoleEnd {
        let me = userId.lowercased()
        do {
            for _ in 0 ..< 3 {
                let staged: Staged
                do {
                    staged = try await stageCall(summary) { view, revision, _ in
                        // Judged on the member list just synced, never on the page's (possibly old) roles.
                        guard view.members.contains(where: { $0.userId.lowercased() == me && $0.roles.contains("members") }) else {
                            throw StageRefused(words: PolicyWords.managersOnly)
                        }
                        if view.unknownPolicies { throw StageRefused(words: FamilySharingWords.unknownPolicies) }
                        guard let policies = try changes(view) else { throw AlreadySet() }
                        return try self.ledger.policiesBody(me: try await self.vault.ownIdentities(), identity: try await self.vault.currentIdentityEnvelope(),
                                                            groupId: summary.id, expectedRevision: revision,
                                                            policies: policies)
                    }
                } catch is AlreadySet {
                    return .landed
                }
                switch staged {
                case .refused(let words): return .refused(words)
                case .unchanged: return .landed
                case .wiped: return .wiped
                case .waiting: return .waiting(ManageWords.earlierWaiting(summary.name))
                case .call(let call):
                    switch try await sendKept(summary.id, outboxId: call.outboxId, entry: call.entry, only: nil) {
                    case .landed: return .landed
                    case .pending(let words): return .pending(words)
                    case .refused(let words): return .refused(words)
                    case .wiped: return .wiped
                    case .otherKeys, .other: return .refused(ManageWords.keepsChanging(summary.name))
                    // Another manager's change landed first: synced, judged and signed again over it.
                    case .stale: continue
                    }
                }
            }
            return .refused(ManageWords.keepsChanging(summary.name))
        } catch let error as GroupsAPIError where error.isNotMember {
            _ = await removedInTurn(summary.id)
            return .wiped
        }
    }
}

extension Vault {
    /*
     * Whether a failed End may have been carried out: no answer, a timeout, the server failing, or an answer that doesn't
     * read. Any other 4xx is the server's refusal, and what this phone refused itself was never sent.
     */
    static func endMayHaveLanded(_ error: Error) -> Bool {
        switch error {
        case DriveAPIError.transport, is CancellationError, is DecodingError: return true
        case DriveAPIError.server(let status, _): return status == 0 || status == 408 || status >= 500
        default: return false
        }
    }

    /*
     * The same for an End in a family folder, a page put in HushOS's place included (`unsaid`). Never a 429: that comes before
     * anything is ended.
     */
    private static func familyEndMayHaveLanded(_ error: Error, _ kept: DriveAPI.Dispatch) -> Bool {
        if case DriveAPIError.server(429, _) = error { return false }
        return kept.unsaid || endMayHaveLanded(error)
    }

    /*
     * End a share or link made from a family folder (the share sheet, a link turned off, the managers'
     * list; docs/family-sharing-design.md 4): the server deletes it (only its maker or a manager may)
     * and marks the item due for new keys; what the list held for it (`endsOf`) leaves the folder's
     * list, best effort; then the item gets new keys (`rekeyFamilyItem`). `look`: how long the list
     * may take before the end is sent all the same. Copies already saved stay with them.
     */
    @discardableResult
    public func endFamilyShare(_ row: FamilyShareRow, look: Duration = .seconds(3)) async throws -> FamilyRekey {
        let workspaceId = row.workspaceId
        // Who it is with, as the row pressed says it: an ended share isn't served any more.
        let grant = FamilyGrantee.of(row).map { FamilyGrant(nodeId: row.nodeId, grantee: $0) }
        let off = if let grant { await endsOf(grant, row, within: look) } else { FamilyOwed() }
        let kept = DriveAPI.Dispatch()
        owe(off.looks, in: workspaceId, asGoes: kept)
        do {
            try await writing {
                guard try await familyTarget(workspaceId) else { throw FamilyWriteError.notOpen }
                try await api.endGrant(row.isLink ? "/links/\(row.id)" : "/shares/\(row.id)", workspaceId: workspaceId, kept: kept)
            }
        } catch {
            // It may have ended all the same, and its row is then gone at the next look, so nobody can press End again: the
            // removal is owed. A refusal ended nothing, and owes nothing, nor does one that never went out.
            await notDone(off, in: workspaceId, kept, error, mayHaveLanded: Self.familyEndMayHaveLanded(error, kept))
            throw error
        }
        // Owed before the list is asked, so an app stopped in between still takes it off later.
        let change = await FamilySharesList.owing(off, in: workspaceId, on: self, than: off.looks)
        let unlisted = grant == nil ? false : try await unlistFamilyShare(change, in: workspaceId)
        let rekey: FamilyRekey
        do {
            rekey = try await rekeyFamilyItem(row.nodeId, in: workspaceId)
        } catch {
            if endsSession(error) { throw error }
            // Ended all the same; the item stays due on the server, and a manager's device takes it up.
            rekey = .left
        }
        // Ended, but its digest is still on the folder's list: said, and tried again (FamilySharesPending).
        if !unlisted { throw FamilyEndUnlisted() }
        return rekey
    }
}

/* What became of new keys for a family item whose share or link ended. */
public enum FamilyRekey: Sendable, Equatable {
    /* Walked to its end, with what it carried. */
    case rekeyed(FamilyCarryTotals)
    /* The folder's own top folder: it changes keys only with the member list (Replace keys), so it stays due. */
    case top
    /* Another key change runs in the folder: it stays due and is taken up after it. */
    case busy
    /* Something stopped it: it stays due. */
    case left
}

extension DriveAPI {
    /* GET /workspaces/:id/rekeys: a family folder's items whose share or link ended and that still need new keys. */
    func rekeysDue(workspaceId: String) async throws -> [String] {
        struct Due: Decodable { struct Node: Decodable { let nodeId: String }; let nodes: [Node] }
        return try await performPublic(try requestPublic("/workspaces/\(workspaceId)/rekeys"), as: Due.self).nodes.map(\.nodeId)
    }
}

extension Vault {
    /*
     * New keys for a family folder's item whose share or link ended (the web's rekeyItem): a Drive key
     * change of the item and everything under it, walked here with the family's carry, so the other
     * listed shares on it are sealed again. The folder's top folder is refused by the server (403
     * `forbidden`): `top`. Another key change running in the folder (409, or the run's top elsewhere): `busy`.
     * `thawing`: the item was set aside, and opens after all. `repair`: it puts back what a key change replaced.
     */
    public func rekeyFamilyItem(_ nodeId: String, in workspaceId: String, thawing: Bool = false, repair: Bool = false) async throws -> FamilyRekey {
        let started: RotationView
        // This account's present keys, before a change that couldn't be walked without them begins at the server.
        _ = try await servedIdentityKeys()
        do {
            started = try await writing {
                guard try await familyTarget(workspaceId) else { throw FamilyWriteError.notOpen }
                return try await api.startRotation(workspaceId: workspaceId, nodeId: nodeId, frozen: thawing, repair: repair)
            }
        } catch DriveAPIError.forbidden {
            return .top
        } catch DriveAPIError.server(409, _) {
            return .busy
        } catch DriveAPIError.rotating {
            return .busy
        } catch DriveAPIError.stale {
            return .busy
        }
        guard started.nodeId.lowercased() == nodeId.lowercased() else { return .busy }
        // Kept until walked to its end: an interrupted one is this account's to resume (rekeyDueItems).
        sharesPending.start(nodeId, in: workspaceId)
        do {
            return .rekeyed(try await resumeItemRotation(WalkTarget(workspaceId: workspaceId, rotationId: nil, nodeId: nodeId, targetEpoch: started.targetEpoch)))
        } catch let stopped as WalkStopped where stopped.waiting {
            // Still running, and taken up again as any key change left part way is (the web's rekeyItem).
            return .busy
        }
    }

    /* An item's key change walked to its end (started here, or found running), then no longer this account's to resume. */
    public func resumeItemRotation(_ target: WalkTarget) async throws -> FamilyCarryTotals {
        let totals = try await FamilyLocks.walks.holding(target.workspaceId) {
            try await walkFamilyFolder(target, progress: { _ in }, checkStop: {})
        }
        sharesPending.finish(target.nodeId, in: target.workspaceId)
        return totals
    }

    /* Every item of a family folder still due for new keys, in turn (a manager's device); stops at the first that waits on another key change. */
    public func rekeyDue(_ workspaceId: String) async throws -> [(nodeId: String, result: FamilyRekey)] {
        var out: [(nodeId: String, result: FamilyRekey)] = []
        for nodeId in try await api.rekeysDue(workspaceId: workspaceId) {
            let result = try await rekeyFamilyItem(nodeId, in: workspaceId)
            out.append((nodeId, result))
            if result == .busy { break }
        }
        return out
    }
}

extension FamilySync {
    /*
     * What follows a family check. On a manager's device, each writable folder with no key change
     * running has its due items re-keyed in turn; a member's only goes on with an item's key change it
     * started. A top folder stays due for Replace keys; the rest go on whatever one met. Then, on every
     * device, each folder's list of shares is read (`seeShares`). What each folder came to, by folder.
     */
    public func rekeyDueItems(_ view: FamilyView) async throws -> [String: [FamilyRekey]] {
        let me = userId.lowercased()
        let manager = view.members.contains { $0.userId.lowercased() == me && $0.roles.contains("members") }
        let pending = vault.sharesPending
        var out: [String: [FamilyRekey]] = [:]
        for area in view.areas where area.openable && area.write == .writable {
            let workspaceId = area.workspaceId
            do {
                var results: [FamilyRekey] = []
                // An item's key change interrupted after it started: walked to its end first (a manager's device, or the
                // member who started it), so it never holds the folder's later key changes back.
                if let target = area.itemWalkTarget, manager || pending.started(in: workspaceId).contains(target.nodeId.lowercased()) {
                    if leftForUpdate(target) { continue }
                    results.append(.rekeyed(try await vault.resumeItemRotation(target)))
                } else if area.rotating {
                    // The top folder's key change (a walk's to finish) or someone else's item: the next check takes it up.
                    continue
                }
                if manager {
                    results += try await vault.rekeyDue(workspaceId).map(\.result)
                    // The folder's top folder changes keys only with the member list: Replace keys, from this device.
                    if results.contains(.top), let summary = summaries[view.groupId] {
                        _ = try await replaceKeys(summary, workspaceId: workspaceId)
                    }
                }
                if !results.isEmpty { out[workspaceId.lowercased()] = results }
            } catch let stopped as WalkStopped where stopped.waiting {
                // Its shared items wait for the folder's list: the rest of the folder's due items after it.
                out[area.workspaceId.lowercased()] = [.busy]
            } catch let stopped as WalkStopped where stopped == .outdated {
                // Nothing more is to be had of this folder before an update.
                if let target = area.itemWalkTarget { leave(target) }
                out[area.workspaceId.lowercased()] = [.busy]
            } catch {
                // A session that ended stops here, for the caller to say; anything else leaves the folder's items due.
                if endsSession(error) { throw error }
                out[area.workspaceId.lowercased()] = [.left]
            }
        }
        try await seeShares(view)
        return out
    }

    /*
     * Reads each writable folder's list of shares, moving this device's mark to it (the web's
     * seeFamilyShares). Someone's shares outlive them only on a device that saw them listed before the
     * member list that marks them left, and any member's device may walk the folder's key change, so
     * every one reads at every check (docs/family-sharing-design.md 3). Only what was there while nobody
     * had left unmarked counts (`departing`): what someone lists after leaving would otherwise be handed
     * the folder's next key. So the member list is asked before the lists and again after them, both
     * held to the one `view` accepted, as is each list: someone who left meanwhile, or left and came
     * back, has moved it, whatever another check accepted since. No mark is kept unless all agree. A list
     * that can't be read waits for the next check. What it says is for a removal, which reads the family again when it moved.
     * `while`: whether what holds the lists still is still in force (a removal's pause); once it isn't, no mark is kept.
     */
    @discardableResult
    func seeShares(_ view: FamilyView, while holds: () -> Bool = { true }) async throws -> Looked {
        let before = try await standing(view)
        guard before == .stood else { return before }
        var seen: [(workspaceId: String, mark: FamilySharesMark)] = []
        for area in view.areas where area.openable && area.write == .writable {
            do {
                guard let mark = try await vault.checkedMark(area.workspaceId) else { continue }
                // Checked against another member list than the one asked about: what it vouches for isn't known.
                guard mark.seen.last?.rosterVersion == view.rosterVersion else { return .changed }
                seen.append((area.workspaceId, mark))
            } catch {
                if endsSession(error) { throw error }
            }
        }
        if seen.isEmpty { return .stood }
        let after = try await standing(view)
        guard after == .stood else { return after }
        guard holds() else { return .unknown }
        for (workspaceId, mark) in seen { try? await vault.keepSeen(workspaceId, mark) }
        return .stood
    }

    /* Whether the family is, on the server, as a view has it with nobody who left still on it; `unknown` with no answer. */
    enum Looked { case stood, changed, unknown }

    private func standing(_ view: FamilyView) async throws -> Looked {
        do {
            let detail = try await api.group(view.groupId)
            if detail.head == nil { return .unknown }
            return Self.departing(view, detail) ? .changed : .stood
        } catch {
            if endsSession(error) { throw error }
            return .unknown
        }
    }

    /*
     * Someone in `view` whom the server no longer lists as active, or whom a manager is told to mark left (`due.markLeft`,
     * told to managers only); or the member list has moved on from it, which may be someone who left, marked or let back in.
     */
    static func departing(_ view: FamilyView, _ detail: GroupDetail) -> Bool {
        guard let head = detail.head, UInt64(exactly: head.version) == view.rosterVersion, (detail.due?.markLeft ?? []).isEmpty else { return true }
        let active = Set(detail.members.filter { $0.state == "active" }.map { $0.userId.lowercased() })
        return view.members.contains { !active.contains($0.userId.lowercased()) }
    }
}
