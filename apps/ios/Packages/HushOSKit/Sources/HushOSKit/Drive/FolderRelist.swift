import Foundation

/*
 * Which of the own drive's folders a pull the server answered lists again: each one shown whose own row, or a row in it,
 * changed, and every one owed a listing (`OwedListings`), changed or not. A screen still on an owed folder (its list, the
 * Move picker) waits on its listing, and nothing else lists it again: the pull after a lifted suspension may change nothing
 * at all.
 */
public enum FolderRelist {
    /*
     * What one pull lists again, with what was owed as it was planned: another pull that finds an owed folder trashed lets go
     * of it (`OwedListings`) while this one's listing is out, and that listing is still one that needs the folder's standing.
     */
    public struct Plan: Sendable, Equatable {
        public let ids: Set<String>
        private let owed: Set<String>

        init(ids: Set<String>, owed: Set<String>) {
            self.ids = ids
            self.owed = owed
        }

        public func owes(_ id: String) -> Bool { owed.contains(id) }
    }

    /* `shown`: each folder on screen with the ids of the rows it lists. */
    public static func after(_ touched: Set<String>, shown: [String: [String]], owed: OwedListings) -> Plan {
        let changed = shown.filter { id, rows in touched.contains(id) || rows.contains(where: touched.contains) }.keys
        return Plan(ids: owed.ids.union(changed), owed: owed.ids)
    }
}

/*
 * The folders a screen waits on with nothing to show, which the next pull that answers lists again (`FolderRelist`): those a
 * withdrawal of the catalogue took off the screens, and a first listing the session's going out stopped before it answered.
 * Each stays owed until a listing of it is shown, or it is found gone or in the trash.
 */
public struct OwedListings: Sendable, Equatable {
    public private(set) var ids: Set<String> = []

    public init() {}

    public var isEmpty: Bool { ids.isEmpty }

    /* Taken off the screens by a withdrawal of the catalogue. */
    public mutating func withdrawn(_ id: String) { ids.insert(id) }

    /*
     * A listing the session's going out (suspended or ended) stopped before it answered. Owed when nothing of the folder is
     * on screen: a first listing (the Move picker just went into it) leaves no rows and no problem, and the picker's task
     * runs again only when the folder shown changes. One on screen keeps its rows, and a withdrawal owes it if they go.
     */
    public mutating func interrupted(_ id: String, shown: Bool) {
        if !shown { ids.insert(id) }
    }

    /* A listing of it was shown. */
    public mutating func listed(_ id: String) { ids.remove(id) }

    /* What an owed folder's listing that answered does, by where the folder stands now (`Vault.standing`). */
    public enum Answer: Equatable, Sendable {
        /* Live: shown, and nothing is owed. */
        case show
        /* In the trash (or under a folder that is), or gone: nothing to put back, and a screen on it leaves. */
        case gone
        /* No verdict (not held here, or under a folder this device hasn't been told of): still owed, asked again next pull. */
        case wait
    }

    /*
     * The catalogue's tree lists what a trashed folder holds (it keeps the trash), so a listing that answered is no verdict
     * that the folder is live: one trashed on another device while the session was out would be put back on screen. Found
     * gone, it is the folder's newest word (`ticket`, this listing's number): an older listing still out shows nothing.
     */
    public mutating func answered(_ id: String, standing: RowStanding, ticket: UInt64, in order: inout ListingOrder) -> Answer {
        switch standing {
        case .live: return .show
        case .held, .removed:
            ids.remove(id)
            _ = order.admits(ticket, of: id)
            return .gone
        case .absent: return .wait
        }
    }

    /* An owed folder's listing that failed: true, and no longer owed, when the server says it is gone or in the trash. */
    public mutating func failed(_ id: String, _ error: Error, ticket: UInt64, in order: inout ListingOrder) -> Bool {
        switch error {
        case DriveAPIError.notFound, DriveAPIError.trashed:
            ids.remove(id)
            _ = order.admits(ticket, of: id)
            return true
        default: return false
        }
    }
}
