import Foundation

/*
 * The key epoch a new node is made at, without a round trip where none is needed.
 *
 * - This account's own drive is personal. The server takes any epoch from 1 to LOW_EPOCH_MAX there, raising its counter to
 *   cover it (packages/db's epochWasAllocated), and when asked hands out 1 to the owner and editors alike (allocateKeyEpochs).
 *   So a new node there is made at 1, as the answer always said, and nothing is asked. The epoch is in the node's key context
 *   with its own id, so two nodes may share it; the next rotation over them draws its target above the counter and re-keys them.
 * - Anything else asks for one right before the node is made: a family folder's counter hands out its next value, which a
 *   key change drawn later stays above, and a share received may be in a family's drive.
 */
extension Vault {
    func newNodeEpoch(in workspaceId: String, family: Bool) async throws -> UInt64 {
        if !family, workspaceId.lowercased() == (try await loadWorkspace()).workspaceId.lowercased() { return 1 }
        return try await api.allocateEpochs(workspaceId: workspaceId, count: 1).from
    }

    /* The same for a file made in `folder`, unless the last ask for it, refused for want of room alone, left one that still serves. */
    func newNumber(in folder: Opened, family: Bool, unused: UnusedNumber?) async throws -> UnusedNumber {
        let standing = folderStanding(folder.node.workspaceId)
        if let unused, unused.number(for: folder, standing: standing) != nil { return unused }
        return UnusedNumber(try await newNodeEpoch(in: folder.node.workspaceId, family: family), for: folder, standing: standing)
    }
}
