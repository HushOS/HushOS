import Foundation

/*
 * Where the Move picker goes from a folder whose listing failed (gone, trashed, refused): the folder above it on the crumbs,
 * else the top of the place the items may move within. Items in someone's share move within that share only, and the crumbs
 * there stop at its top folder, so a share's top folder found unavailable, or a folder whose row isn't known, never falls
 * back to one's own Files: the picker would offer folders the move can't use.
 */
public enum MoveRecovery {
    /*
     * `trail`: the folders the crumbs reach, from the top down to `current` (empty when its row isn't known). `filesRoot`:
     * the own drive's top folder. `inShare`: the items are in someone's share, whose top folder is `shareRoot` when known.
     * Nil: stay, and say the folder isn't available.
     */
    public static func from(_ current: String, trail: [String], filesRoot: String?, inShare: Bool, shareRoot: String?) -> String? {
        if !inShare, current == filesRoot { return nil }
        if let above = trail.last(where: { $0 != current }) { return above }
        guard inShare else { return filesRoot }
        guard let shareRoot, shareRoot != current else { return nil }
        return shareRoot
    }
}
