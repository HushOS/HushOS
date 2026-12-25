import Foundation

/*
 * What changed in this account's own drive since the photos were last looked at: its files by id, or all of it. A folder that
 * was moved, put in the Trash, brought back or deleted says something of everything below it, so then it is all of it. Held by
 * the vault, and told by its table of opened rows (`NodeTable`) and by whatever takes a row out of view without touching one.
 */
final class PhotoNews {
    private(set) var all = false
    private(set) var files: Set<String> = []
    /* Folders whose row was dropped to be read again, and where each was. */
    private var away: [String: Place] = [:]
    private struct Place: Equatable {
        let parent: String?, trashed: Bool
        init(_ row: Opened) { (parent, trashed) = (row.node.parentId, row.node.trashedAt != nil) }
    }
    /* Asked for once there is news where there was none. Nil: nobody keeps the photos, and nothing is noted. */
    var wake: (() -> Void)? { didSet { away = [:] } }

    func row(_ id: String, was: Opened?, now: Opened?) {
        guard wake != nil, let row = now ?? was else { return }
        guard row.isFolder else { return file(id) }
        let before = away.removeValue(forKey: id) ?? was.map(Place.init)
        if let now {
            // A new name says nothing of what is inside.
            if before != Place(now) { everything() }
        } else {
            away[id] = before
        }
    }

    /* The feed says it is deleted, or stands nowhere it can be shown: its row was let go of before. */
    func gone(_ id: String) {
        if away.removeValue(forKey: id) == nil { file(id) } else { everything() }
    }

    /* It moved here before its row says so. Its row may have been let go of just now; one never seen may be a folder. */
    func moved(_ id: String) {
        if away.removeValue(forKey: id) != nil || !files.contains(id) { everything() }
    }

    func file(_ id: String) {
        guard let wake, !all else { return }
        files.insert(id)
        if files.count == 1 { wake() }
    }

    func everything() {
        guard let wake else { return }
        (all, files) = (true, [])
        wake()
    }

    func take() -> (all: Bool, files: Set<String>) {
        defer { (all, files) = (false, []) }
        return (all, files)
    }
}
