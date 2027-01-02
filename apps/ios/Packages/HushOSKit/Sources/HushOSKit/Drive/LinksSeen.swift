import Foundation
import HushOSCore

/*
 * The highest version of each family folder's list of links that this phone has read (docs/editable-links-design.md 19,
 * the web's links-seen.ts): only ever raised, and only by a list that opened, so the server can't hand out an older one for
 * the present one. One file per account in `local/groups`, out of backups and wiped with the account. One that doesn't read
 * is none: the core's own count holds for as long as it is unlocked.
 */
struct LinksSeen: Sendable {
    /* The folder's document itself. */
    static let documentKind = "add-links"

    let folder: URL
    let userId: String
    /* As FamilySharesMarks: written only while the session stands, one change at a time under its lock. */
    var session: CopySession? = nil

    private var file: URL? {
        guard FamilyRecords.valid(userId.lowercased()) else { return nil }
        return folder.appendingPathComponent("\(userId.lowercased()).links-seen.json")
    }

    private func all() -> [String: UInt64] {
        guard let file, let data = try? Data(contentsOf: file) else { return [:] }
        return (try? JSONDecoder().decode([String: UInt64].self, from: data)) ?? [:]
    }

    func read(_ workspaceId: String) -> UInt64 { all()[workspaceId.lowercased()] ?? 0 }

    /* What can't be written is read again another time: never a reason to stop what read it. */
    func raise(_ read: [LinksRead]) {
        guard !read.isEmpty else { return }
        guard let session else { return store(read) }
        _ = session.whileOpen { store(read) }
    }

    private func store(_ read: [LinksRead]) {
        guard let file else { return }
        let held = all()
        let next = read.reduce(into: held) { all, one in
            let key = one.workspaceId.lowercased()
            all[key] = max(all[key] ?? 0, one.version)
        }
        guard next != held, let data = try? JSONEncoder().encode(next) else { return }
        _ = Unbacked.folder(folder)
        try? data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }
}

extension Vault {
    nonisolated var linksSeen: LinksSeen {
        LinksSeen(folder: Unbacked.local.appendingPathComponent("groups", isDirectory: true), userId: session.userId, session: copySession)
    }
}
