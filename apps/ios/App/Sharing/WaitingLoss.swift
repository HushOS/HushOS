import HushOSKit
import SwiftUI

/*
 * What a deletion takes of what came through links and isn't added yet (HushOSKit's WaitingLoss): asked of the server each time,
 * before the question, and sent with its answer. Files sent through anybody's links count, where this account may delete the folder.
 */
extension DriveStore {
    /* With nothing known to wait, where the server has no such links or can't be asked. */
    private func waitingLoss(_ goes: ([WaitingCount]) async throws -> [WaitingCount]) async -> WaitingLoss {
        do { return .of(try await goes(try await vault.waitingCounts() ?? []).map(\.told)) } catch { return .failed }
    }

    /* Of these rows of the Trash. */
    func waitingLoss(trash rows: [TrashRow]) async -> WaitingLoss {
        let folders = Set(rows.filter(\.item.isFolder).map { $0.id.lowercased() })
        return folders.isEmpty ? .nothing : await waitingLoss { $0.filter { $0.goesWith(folders) } }
    }

    /* Of the whole of one's own, which the server empties with what the list doesn't show. Nil where the server can't be asked. */
    func waitingLoss(emptying shown: TrashShown) async -> WaitingLoss? {
        do { return try await vault.waitingInTrash(upTo: shown).map { .of($0.map(\.told)) } } catch { return .failed }
    }

    /* With an item that doesn't open here: it is still in its folder, so by the way down to each link's. */
    func waitingLoss(with item: UnreadableItem) async -> WaitingLoss {
        item.isFolder ? await waitingLoss { $0.filter { $0.isIn(item.id) } } : .nothing
    }

    /* In a family's folders, by the family's own list of them: one may not be open on this phone. */
    func waitingLoss(family groupId: String) async -> WaitingLoss {
        await waitingLoss { waiting in
            if waiting.isEmpty { return [] }
            guard let folders = try await self.inFamily(nil, { try await $0.folderWorkspaces(of: groupId) }) else { throw CancellationError() }
            return waiting.filter { folders.contains($0.workspaceId.lowercased()) }
        }
    }

    /* With the account: in its own drive, and in the folders of a family nobody else is in. */
    func waitingLossOfAccount() async -> WaitingLoss {
        await waitingLoss { waiting in
            if waiting.isEmpty { return [] }
            guard let stay = try await self.inFamily(nil, { try await $0.sharedFolderWorkspaces() }) else { throw CancellationError() }
            return waiting.filter { !stay.contains($0.workspaceId.lowercased()) }
        }
    }

    /* Delete family folder pressed: asked once what it would take with it is known. */
    func askDeleteFolder(_ ask: DeleteFolderAsk) {
        guard let session = beginSession() else { return }
        let token = deletingFolder.begin()
        Task {
            var ask = ask
            let folder = ask.workspaceId.lowercased()
            ask.loss = await waitingLoss { $0.filter { $0.workspaceId.lowercased() == folder } }
            if current(session), manages(ask.groupId) { deletingFolder.counted(ask, token) } else { deletingFolder.over(token) }
        }
    }

    /* With each read of a Trash: what of it waits from links, and whether the server has such links at all. */
    func readTrashWaits(_ place: TrashPlace, _ rows: [TrashRow], _ session: Session) async {
        guard let turn = trashes[place]?.waits.begin() else { return }
        let folders = rows.contains { $0.mayDelete && $0.item.isFolder }
        do {
            let answer = try await inSession(session) { vault -> (offered: Bool, counts: [WaitingCount]) in
                if !folders { return (try await vault.addLinksOffered(), []) }
                let counts = try await vault.waitingCounts()
                return (counts != nil, counts ?? [])
            }
            if let answer { trashes[place]?.waits.read(answer.offered ? answer.counts : nil, turn) }
        } catch {
            trashes[place]?.waits.unanswered(turn)
        }
    }
}

/* In a sheet that stays open: said once known, with another try. `families`: a family's folders go too. */
struct WaitingLossLine: View {
    let loss: WaitingLoss?
    var after: AskedAgain? = nil
    var families = false
    let again: () -> Void

    var body: some View {
        if let words = loss?.words(after: after, families: families) {
            VStack(alignment: .leading, spacing: Alpine.Space.s1) {
                Text(words).font(Theme.Text.callout).foregroundStyle(loss == .failed ? Alpine.danger : Alpine.ink)
                if loss == .failed { Button("Try again", action: again).font(Theme.Text.callout.weight(.semibold)).foregroundStyle(Alpine.primary).buttonStyle(.borderless) }
            }
        }
    }
}
