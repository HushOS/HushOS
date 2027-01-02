import Foundation
import HushOSCore

/*
 * Replace keys for one family folder (the web's lib/groups/removal.ts replaceKeys, Android's
 * FamilyRemoval.replaceKeys): a roster call that gives the folder a new area key and its top folder
 * a new key, sent on route 24 through the one staging gate and the outbox, as every roster call is.
 * What it is built from is read afresh on every attempt (lib/groups/rotations.ts): the top folder as
 * route 29 serves it, a target epoch drawn from the folder's epochs, and each workspace document the
 * folder holds (its tag list, its list of shares and that of its links), which the core opens under the key being
 * replaced and seals again under the new one. The top folder's shares and links go with their
 * records, the family's member lists and this device's mark of the list, so only those that verify
 * and are listed are sealed again (the list read and, on a manager's device, written again first if
 * someone wrote it out of turn). Once it lands, the rest of the folder is walked as any key change
 * from its top folder is (FamilyArea.walkTarget). On iOS this is run for a folder whose top folder an
 * ended share or link left due (rekeyDueItems): nothing else re-keys a top folder.
 */
extension FamilySync {
    public func replaceKeys(_ summary: GroupSummary, workspaceId: String) async throws -> RoleEnd {
        try await exclusive(summary.id) { try await self.replaceKeysInTurn(summary, workspaceId: workspaceId) }
    }

    func replaceKeysInTurn(_ summary: GroupSummary, workspaceId: String) async throws -> RoleEnd {
        let me = userId.lowercased()
        do {
            // One kept for this folder goes first, and landing it is this change made: a second would give the folder new keys twice.
            for kept in try records.outboxList(userId: userId, groupId: summary.id) {
                switch try await sendKept(summary.id, outboxId: kept.outboxId, entry: kept.entry, only: .rotation(workspaceId: workspaceId), saysLater: true) {
                case .landed: return .landed
                case .pending(let words): return .pending(words)
                case .wiped: return .wiped
                default: continue
                }
            }
            for _ in 0 ..< 3 {
                let staged = try await stageCall(summary) { view, revision, kems in
                    guard view.members.contains(where: { $0.userId.lowercased() == me && $0.roles.contains("members") }) else {
                        throw StageRefused(words: PolicyWords.managersOnly)
                    }
                    let rotation = try await self.areaRotation(summary.id, workspaceId: workspaceId)
                    return try self.ledger.areaRotationBody(me: try await self.vault.ownIdentities(), identity: try await self.vault.currentIdentityEnvelope(),
                                                            groupId: summary.id, expectedRevision: revision, rotation: rotation,
                                                            accountKeyVersion: try await self.vault.accountKeyVersion(), kems: kems)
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
                    // The folder or the member list moved first: read again and built again over it.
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

    /*
     * This device's mark as the call takes it: one kept that doesn't read is handed on as one the core can't judge by (a
     * digest no list has), so the shares end and the call goes on; never as none, nor in the way of new keys.
     */
    static func markForCall(_ marks: FamilySharesMarks, _ workspaceId: String) -> FamilySharesMark? {
        do { return try marks.read(workspaceId) } catch {
            return FamilySharesMark(seen: [SeenList(rosterVersion: 1, listVersion: 1, digest: "", records: nil)], documentVersion: nil)
        }
    }

    /*
     * What the call re-keys the folder from, read afresh: never kept, since each answer says the folder moved. `kinds`: those
     * the call carries or the server names beyond the ones this phone knows; one left out would be refused `document-stale`
     * at every send.
     */
    func areaRotation(_ groupId: String, workspaceId: String, kinds: Set<String> = []) async throws -> AreaRotation {
        // Before anything is asked of the server: a list of links read here meanwhile is newer than the one this call gets,
        // and no reason to drop that.
        let linksSeen = vault.linksSeen.read(workspaceId)
        // The list first: one written out of turn is written again now, so the call vouches for the top folder's shares by
        // it, and its mark is read after. The core never refuses the call over the list: what it can't vouch for ends.
        await vault.settleList(workspaceId)
        let served = try await api.areaRoot(groupId, workspaceId: workspaceId)
        // Drawn after the top folder is read: the target is above every epoch the folder carries.
        let target = try await vault.familyEpoch(workspaceId)
        var documents: [ServedDocument] = []
        for kind in kinds.union(Self.documentKinds).sorted() {
            guard let document = try await vault.api.document(workspaceId: workspaceId, kind: kind) else { continue }
            documents.append(ServedDocument(kind: document.kind, version: try document.listVersion, envelope: try base64urlDecode(value: document.envelope)))
        }
        // As a roster rotation re-keys a top folder: under the area key one version on from the one it is under now.
        var root = Vault.rotating(served, under: served.node.parentKeyEpoch, workspaceId: workspaceId)
        root.parentId = workspaceId
        root.wrappedParentKeyEpoch = served.node.parentKeyEpoch
        // Epochs no server counts to are refused, never converted or added to.
        let (next, overflows) = served.node.parentKeyEpoch.addingReportingOverflow(1)
        guard !overflows, let changeSeq = UInt64(exactly: served.node.changeSeq ?? 0) else { throw FamilyFailure(message: FamilyWords.couldntCheckKeys) }
        root.parentKeyEpoch = next
        let shared = !served.shares.isEmpty || !served.links.isEmpty
        let familyShares = shared
            ? FamilySharesRotation(rosters: try await vault.servedRosters(of: workspaceId), mark: Self.markForCall(vault.sharesMarks, workspaceId))
            : nil
        return AreaRotation(workspaceId: workspaceId, targetEpoch: target, root: root, changeSeq: changeSeq,
                            documents: documents, familyShares: familyShares, linksSeen: linksSeen)
    }
}

extension Vault {
    /* One key epoch drawn from a family folder, as a write there (its final gate): the target a Replace keys goes to. */
    func familyEpoch(_ workspaceId: String) async throws -> UInt64 {
        try await writing {
            guard try await familyTarget(workspaceId) else { throw FamilyWriteError.notOpen }
            return try await api.allocateEpochs(workspaceId: workspaceId, count: 1).from
        }
    }
}
