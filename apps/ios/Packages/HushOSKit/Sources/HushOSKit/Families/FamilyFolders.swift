import Foundation
import HushOSCore

/* What New family folder, or Delete family folder, came to. */
public enum FolderEnd: Sendable, Equatable {
    case landed
    /* No definite answer yet: kept on this phone, sent again at the next open. */
    case pending(String)
    case refused(String)
    /* More files wait in it, sent through links, than was told: nothing was changed, and whoever asked is asked again. */
    case filesWaiting(FilesWaiting)
    case wiped
}

extension FamilySync {
    /*
     * New family folder (route 21, the web's createFamilyFolder, Android's createFolder): a member
     * list change of its own listing the folder's key, the key granted to everyone in the family, and
     * the folder's top folder named and sealed on this phone (the core's `area_create_body`), kept
     * and sent through the one staging gate. An earlier change kept unanswered is said first, never
     * sent in its place; another manager's change (`stale`) is built over. `name` is checked.
     */
    public func createFolder(_ summary: GroupSummary, name: String) async throws -> FolderEnd {
        // Refused in the core's words before anything is read or signed (the core checks it again as it signs).
        let name = try checkName(name: name)
        return try await exclusive(summary.id) {
            do {
                return try await self.createFolderInTurn(summary, name: name)
            } catch let error as GroupsAPIError where error.isNotMember {
                _ = await self.removedInTurn(summary.id)
                return .wiped
            }
        }
    }

    private func createFolderInTurn(_ summary: GroupSummary, name: String) async throws -> FolderEnd {
        for _ in 0 ..< 3 {
            let staged = try await stageCall(summary) { _, revision, kems in
                try self.ledger.areaCreateBody(me: try await self.vault.ownIdentities(), identity: try await self.vault.currentIdentityEnvelope(),
                                               groupId: summary.id, expectedRevision: revision, name: name,
                                               accountKeyVersion: try await self.vault.accountKeyVersion(), kems: kems)
            }
            switch staged {
            case .refused(let words): return .refused(words)
            case .wiped: return .wiped
            case .waiting: return .refused(ManageWords.earlierWaiting(summary.name))
            case .unchanged: return .refused("Nothing was changed.")
            case .call(let call):
                let end: CallEnd
                do {
                    end = try await sendKept(summary.id, outboxId: call.outboxId, entry: call.entry, only: nil)
                } catch {
                    // Kept on this phone once staged: whatever went wrong after (the server may even have taken it), the
                    // same call is settled at the next open, never a second folder made over it. A lost session, a family
                    // this account is no longer in and a cancelled turn go on as they would anywhere.
                    if error is CancellationError || (error as? GroupsAPIError)?.isNotMember == true { throw error }
                    if case DriveAPIError.notAuthenticated = error { throw error }
                    if case AuthError.sessionEnded = error { throw error }
                    return .pending(GroupsAPIError.noAnswer)
                }
                switch end {
                case .landed: return .landed
                case .pending(let words): return .pending(words)
                case .refused(let words): return .refused(words)
                case .wiped: return .wiped
                case .otherKeys, .other: return .refused("Nothing was changed.")
                // Dropped and synced by the outbox: signed again over the new head.
                case .stale: continue
                }
            }
        }
        return .refused(ManageWords.keepsChanging(summary.name))
    }

    /*
     * Delete family folder (route 21's tombstone, the web's deleteFamilyFolder, Android's deleteFolder): a member list
     * change of its own that retires the folder (the core's `area_delete_body`), kept and sent through the one staging
     * gate. The server stops serving it to everyone and deletes its files after 30 days, as the trash does; nothing
     * brings it back. An earlier change kept unanswered is said first, never sent in its place; another manager's change
     * (`stale`) is built over. `waiting`: what the question said waits in it, sent through links. It is kept with the change,
     * so one sent again later still says what was told, and a kept one goes with its own: refused for what came since, it is
     * dropped and the question asked again.
     */
    public func deleteFolder(_ summary: GroupSummary, workspaceId: String, waiting: [WaitingTold] = []) async throws -> FolderEnd {
        try await exclusive(summary.id) {
            do {
                return try await self.deleteFolderInTurn(summary, workspaceId: workspaceId.lowercased(), waiting)
            } catch let error as GroupsAPIError where error.isNotMember {
                _ = await self.removedInTurn(summary.id)
                return .wiped
            }
        }
    }

    private func deleteFolderInTurn(_ summary: GroupSummary, workspaceId: String, _ waiting: [WaitingTold]) async throws -> FolderEnd {
        for _ in 0 ..< 3 {
            let staged = try await stageCall(summary) { _, revision, kems in
                try self.ledger.areaDeleteBody(me: try await self.vault.ownIdentities(), identity: try await self.vault.currentIdentityEnvelope(),
                                               groupId: summary.id, expectedRevision: revision, workspaceId: workspaceId, waiting: waiting, kems: kems)
            }
            switch staged {
            case .refused(let words): return .refused(words)
            case .wiped: return .wiped
            case .waiting: return .refused(ManageWords.earlierWaiting(summary.name))
            case .unchanged: return .refused("Nothing was changed.")
            case .call(let call):
                let end: CallEnd
                do {
                    end = try await sendKept(summary.id, outboxId: call.outboxId, entry: call.entry, only: nil)
                } catch {
                    // Kept on this phone once staged: settled at the next open, as New family folder's is.
                    if error is CancellationError || (error as? GroupsAPIError)?.isNotMember == true { throw error }
                    if case DriveAPIError.notAuthenticated = error { throw error }
                    if case AuthError.sessionEnded = error { throw error }
                    return .pending(GroupsAPIError.noAnswer)
                }
                switch end {
                case .landed: return .landed
                case .pending(let words): return .pending(words)
                case .refused(let words):
                    if case .answered(let answer)? = refusals[summary.id], let waits = FilesWaiting(status: answer.status, code: answer.code, data: answer.detail, says: answer.message) { return .filesWaiting(waits) }
                    return .refused(words)
                case .wiped: return .wiped
                case .otherKeys, .other: return .refused("Nothing was changed.")
                // Dropped and synced by the outbox: signed again over the new head.
                case .stale: continue
                }
            }
        }
        return .refused(ManageWords.keepsChanging(summary.name))
    }
}
