import Foundation
import HushOSCore

/*
 * The highest version of each family folder's list of links that this phone has read (docs/editable-links-design.md 19,
 * the web's links-seen.ts): only ever raised, and only by a list that opened, so the server can't hand out an older one for
 * the present one. One file per account in `local/groups`, out of backups and wiped with the account. Raised by what the
 * core read (`linksReadHere`) after every call that may have read a list, one that failed too.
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

    /* Nil where there is a file that can't be read now: it isn't none. */
    private func all() -> [String: UInt64]? {
        guard let file else { return nil }
        do {
            let data = try Data(contentsOf: file)
            return (try? JSONDecoder().decode([String: UInt64].self, from: data)) ?? [:]
        } catch {
            return (error as? CocoaError)?.code == .fileReadNoSuchFile ? [:] : nil
        }
    }

    /* 0 before the first, and where it can't be read: the core's own count holds for as long as it is unlocked. */
    func read(_ workspaceId: String) -> UInt64 { all()?[workspaceId.lowercased()] ?? 0 }

    /* What can't be read or written now stays as it is, for another time: never a reason to stop what read the list. */
    func raise(_ read: [LinksRead]) {
        guard !read.isEmpty else { return }
        guard let session else { return store(read) }
        _ = session.whileOpen { store(read) }
    }

    private func store(_ read: [LinksRead]) {
        guard let file, let held = all() else { return }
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
