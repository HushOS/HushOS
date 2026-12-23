import Foundation

/*
 * Whose item it is, for what a screen says about who can open it. One's own is said only once one's own workspace is
 * known and is the item's: it loads with the top folder, so an app opened straight on Shared doesn't have it yet, and
 * someone else's file must never read "Only you". Not known says nothing, as Android does (`whoCanOpenSentence`).
 */
public enum ItemOwner: Sendable, Equatable {
    case own, family, shared, unknown

    /* `received`: the workspaces of what others share with this account, which are theirs whether or not one's own is known. */
    public static func of(workspace: String, family: Bool, own: String?, received: some Sequence<String>) -> ItemOwner {
        if family { return .family }
        let workspace = workspace.lowercased()
        if let own, own.lowercased() == workspace { return .own }
        if own != nil || received.contains(where: { $0.lowercased() == workspace }) { return .shared }
        return .unknown
    }
}
