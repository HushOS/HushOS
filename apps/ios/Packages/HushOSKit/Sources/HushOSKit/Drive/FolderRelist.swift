import Foundation

/*
 * Which of the own drive's folders a pull the server answered lists again: each one shown whose own row, or a row in it,
 * changed, and every one owed a listing (`OwedListings`), changed or not. A screen still on an owed folder (its list, the
 * Move picker) waits on its listing, and nothing else lists it again: the pull after a lifted suspension may change nothing
 * at all.
 */
public enum FolderRelist {
    /*
     * One of them, with the drive it is in as far as the screens say, and whether it was owed as the pull planned it: another
     * pull that finds it trashed lets go of it (`OwedListings`) while this one's listing is out, and that listing is still one
     * that needs the folder's standing.
     */
    public struct Folder: Sendable, Equatable {
        public let id: String
        public let drive: String?
        let owed: Bool
    }

    /* `shown`: each folder on screen with the ids of the rows it lists. `drive`: the one a folder is in (`FolderDrive`). */
    public static func after(_ touched: Set<String>, shown: [String: [String]], owed: OwedListings, drive: (String) -> String?) -> [Folder] {
        let changed = shown.filter { id, rows in touched.contains(id) || rows.contains(where: touched.contains) }.keys
        return owed.ids.union(changed).map { Folder(id: $0, drive: drive($0), owed: owed.ids.contains($0)) }
    }
}

/* The drive a folder is in, as what is drawn says. */
public enum FolderDrive {
    /*
     * `child`: a row it lists. `families`: their top folders, whose rows are in no listing. `row`: its own, where one is drawn.
     * `mounts`: the shares received, whose top folders sit in their owners' folders, so only the mount says. Nil when nothing does.
     */
    public static func of(_ id: String, child: Opened?, families: [FamilyArea], row: Opened?, mounts: [ShareMount]) -> String? {
        child?.node.workspaceId ?? families.first { $0.root?.id == id }?.workspaceId ?? row?.node.workspaceId
            ?? mounts.first { $0.root?.id == id }?.root?.node.workspaceId
    }

    /* Whether a list of a folder in `drive` may be drawn where `drawn` (`of`) is what the screens have: not over another drive's folder of the same id. */
    public static func shows(_ drive: String?, over drawn: String?) -> Bool {
        guard let drive, let drawn else { return true }
        return drive.lowercased() == drawn.lowercased()
    }
}

/* What listing a folder again found (`Vault.relist`). */
public enum Relisted: Sendable {
    case listed(FolderContents)
    /* An owed folder in the trash (or under one that is), or gone: nothing to put back, and a screen on it leaves. */
    case gone
    /* No answer, or no verdict on an owed one (not held here, or under a folder this device hasn't been told of): asked again next pull. */
    case wait
}

extension Vault {
    /*
     * A folder a pull lists again. The catalogue's tree lists what a trashed folder holds (it keeps the trash), so a listing
     * that answered is no verdict that an owed folder is live: one trashed on another device while the session was out would be
     * put back on screen. It stands where the vault holds it, when the screens can't say its drive: asked of one's own, a
     * folder in someone's share is never there, and would be listed at every pull for good.
     */
    public func relist(_ folder: FolderRelist.Folder, holding held: [NodeRef] = []) async -> Relisted {
        do {
            let found = try await contents(of: folder.id, in: folder.drive, holding: held)
            guard folder.owed else { return .listed(found) }
            let said = folder.drive.map { NodeRef(workspaceId: $0, nodeId: folder.id) } ?? opened.ref(for: folder.id)
            // Held nowhere: no verdict.
            guard let ref = said ?? shownWorkspace.map({ NodeRef(workspaceId: $0.workspaceId, nodeId: folder.id) }) else { return .wait }
            switch standing(of: ref) {
            case .live: return .listed(found)
            case .held, .removed: return .gone
            case .absent: return .wait
            }
        } catch DriveAPIError.notFound, DriveAPIError.trashed {
            return .gone
        } catch { return .wait }
    }
}

/*
 * The folders a screen waits on with nothing to show, which the next pull that answers lists again (`FolderRelist`): those a
 * withdrawal of the catalogue took off the screens, and a first listing that the session's going out, or the server's
 * refusal of the drive, stopped before it answered.
 * Each stays owed until a listing of it is shown, or it is found gone or in the trash.
 */
public struct OwedListings: Sendable, Equatable {
    public private(set) var ids: Set<String> = []

    public init() {}

    public var isEmpty: Bool { ids.isEmpty }

    /* Taken off the screens by a withdrawal of the catalogue. */
    public mutating func withdrawn(_ id: String) { ids.insert(id) }

    /*
     * A listing the session's going out (suspended or ended), or a refused drive, stopped before it answered. Owed when nothing of the folder is
     * on screen: a first listing (the Move picker just went into it) leaves no rows and no problem, and the picker's task
     * runs again only when the folder shown changes. One on screen keeps its rows, and a withdrawal owes it if they go.
     */
    public mutating func interrupted(_ id: String, shown: Bool) {
        if !shown { ids.insert(id) }
    }

    /* A listing of it was shown. */
    public mutating func listed(_ id: String) { ids.remove(id) }

    /*
     * A pull's listing of `folder`, numbered `ticket`, answered: what to show, if anything. Found gone, nothing is owed for it,
     * and that is the folder's newest word: an older listing still out shows nothing when it lands.
     */
    public mutating func answered(_ folder: FolderRelist.Folder, _ found: Relisted, ticket: UInt64, in order: inout ListingOrder) -> FolderContents? {
        switch found {
        case .listed(let contents): return contents
        case .gone:
            ids.remove(folder.id)
            _ = order.admits(ticket, of: folder.id)
            return nil
        case .wait: return nil
        }
    }
}
