import Foundation

/*
 * What the folder screen offers for an item (docs/folder-capabilities.md): one value, decided
 * here from where the item is and nowhere else. The folder screen, its row menu and swipes, the
 * selection bar, Info, the viewer's buttons and the move picker read it; none of them turns an
 * action on or off by its own check. The vault decides again on every write.
 * The web and Android keep the same table, cell for cell.
 */

/* Where an item, or a folder shown, is. */
public enum FolderPlace: Sendable, Equatable, Hashable {
    /* In My files. */
    case mine
    /*
     * In a family folder, with what this device may do there now. `mayShare`: the family's sharing setting allows this
     * person (docs/family-sharing-design.md 1, `AcceptedRosters.mayShare`); off, or not known, shares nothing.
     */
    case family(FamilyAccess, mayShare: Bool = false)
    /*
     * Shared with this person by someone else. `editor`: an editor's share (the widest role this
     * account holds in that drive). `toolsBeside`: the nearest share above the item's own folder is
     * an editor's folder, so a file tool's result can land beside it (EditRights.mayEdit); a file
     * shared on its own never takes one.
     */
    case shared(editor: Bool, toolsBeside: Bool)
    /* Not known yet (one's own drive not loaded, a folder whose row isn't here): open and Info only, never taken for one's own. */
    case unknown
}

/* What this device may do in a family folder now. */
public enum FamilyAccess: Sendable, Equatable, Hashable, CaseIterable {
    /* Its keys checked at the latest version here: changes go through. */
    case writable
    /* This person may not write there, or this device can't check the family's keys: open only. */
    case readOnly
    /* Writable, but a key change hasn't reached this folder yet: nothing new is made in it until it has (uploads wait in the queue). */
    case waiting

    var writes: Bool { self != .readOnly }
}

public struct FolderCapabilities: Sendable, Equatable {
    /* Open, preview, download, send a copy, Open in. */
    public let open: Bool
    /* Info. */
    public let info: Bool
    /* Versions (a file's); restoring or deleting an earlier one is a change (`change`). */
    public let versions: Bool
    /* Copy, to paste within the same place. */
    public let copy: Bool
    /* Keep on this phone. */
    public let keepOffline: Bool
    /* Rename, move, colour, Move to Trash. */
    public let change: Bool
    /* Upload and paste into it (a family folder's upload waits out a key change in the queue). */
    public let upload: Bool
    /* New folder in it. */
    public let newFolder: Bool
    /* Edit, Convert, Edit pages, Extract, Compress: what lands beside the source. */
    public let editTools: Bool
    /* Tags: change an item's tags and the list's (a read-only family folder still shows its tags). */
    public let tags: Bool
    /* Share with people, links, and Who can open as a way in. */
    public let share: Bool
    /* Save a copy to My files. */
    public let saveCopy: Bool
    /* Report. */
    public let report: Bool
    private let updateOwed: Bool
    /* A file that came by a link may be reported wherever it lies, but as anything only while the server serves this version. */
    public func reports(_ item: Opened) -> Bool { report || !updateOwed && item.mayReportSent }
    /*
     * Restore and Delete forever, from the Trash: only where this device may write. What an editor trashed in someone
     * else's folder is in its owner's Trash, never this person's.
     */
    public let restore: Bool
    /*
     * Who can open it, as a list's line and Info say it: one's own grants, or, in a family folder, the family's and its
     * items' (read by any member whatever the sharing setting). Not in a folder shared with this person: others' grants.
     */
    public let whoCanOpen: Bool

    /*
     * Remove location and camera details, by replacing the file and deleting its earlier versions: where this device may
     * change it and its versions now. Not in a family folder while a key change is on its way there (`editTools`).
     */
    public var replaceOriginal: Bool { change && versions && editTools }

    /* Select, for the selection bar: offered while anything it holds may be copied or changed. */
    public var select: Bool { copy || change }

    /*
     * `updateOwed`: the server serves this version no more (AppUpdate), so only what is on this phone works, wherever it is
     * from: a kept file opens, goes to another app, and comes off the phone.
     */
    public init(_ place: FolderPlace, updateOwed: Bool = false) {
        open = true
        self.updateOwed = updateOwed
        info = !updateOwed
        if updateOwed {
            keepOffline = true
            (versions, copy, change, upload, newFolder, editTools) = (false, false, false, false, false, false)
            (tags, share, saveCopy, report, restore, whoCanOpen) = (false, false, false, false, false, false)
            return
        }
        switch place {
        case .mine:
            versions = true
            copy = true
            keepOffline = true
            change = true
            upload = true
            newFolder = true
            editTools = true
            tags = true
            share = true
            saveCopy = false
            report = false
            restore = true
            whoCanOpen = true
        case .family(let access, let mayShare):
            versions = true
            // Copy stays within the place it is in; a family folder takes a paste only while this device may write there.
            copy = access.writes
            // Read-only folders too: a kept copy is the family's, comes down through it alone and goes with it (FamilyKeeps).
            keepOffline = true
            change = access.writes
            upload = access.writes
            newFolder = access == .writable
            editTools = access == .writable
            // The family folder's own tag list, sealed under its area key: a key change re-seals it with the member list,
            // not folder by folder, so a walk still on its way doesn't hold it up (as colour). Read-only: shown, not changed.
            tags = access.writes
            // Sharing: as the family's managers allow this person, and only where a share's record can be signed now
            // (the folder writable here, no key change waiting: the core refuses either).
            share = mayShare && access == .writable
            saveCopy = false
            report = false
            // Putting back or deleting forever is a write like any other: only where this device may (a key change holds up neither).
            restore = access.writes
            whoCanOpen = true
        case .unknown:
            (versions, copy, keepOffline, change, upload, newFolder) = (false, false, false, false, false, false)
            (editTools, tags, share, saveCopy, report, restore) = (false, false, false, false, false, false)
            whoCanOpen = false
        case .shared(let editor, let toolsBeside):
            // Earlier versions are an editor's to see; tools need an editor's share on a folder above.
            versions = editor
            copy = true
            keepOffline = true
            change = editor
            upload = editor
            newFolder = editor
            editTools = editor && toolsBeside
            tags = false
            share = false
            saveCopy = true
            report = true
            restore = false
            whoCanOpen = false
        }
    }

    /*
     * Whether a copy (not a move) from `source` into `destination` would cross between one's own files and a
     * family folder, or between two family folders: Copy stays within its place; only Move crosses.
     */
    public static func copyCrosses(from source: String, sourceFamily: Bool, to destination: String, destinationFamily: Bool) -> Bool {
        (sourceFamily || destinationFamily) && source.lowercased() != destination.lowercased()
    }

    /* Said where a copy would cross. */
    public static let copyCrossRefused = "Use Move to take it to or from a family folder."

    /* Every action allowed for each of `places`: what a selection offers. Nothing for none. */
    public static func all(_ places: [FolderPlace]) -> FolderCapabilities? {
        guard let first = places.first else { return nil }
        return places.dropFirst().reduce(FolderCapabilities(first)) { $0.meet(FolderCapabilities($1)) }
    }

    private init(open: Bool, info: Bool, versions: Bool, copy: Bool, keepOffline: Bool, change: Bool, upload: Bool, newFolder: Bool,
                 editTools: Bool, tags: Bool, share: Bool, saveCopy: Bool, report: Bool, restore: Bool, whoCanOpen: Bool) {
        (self.open, self.info, self.versions, self.copy, self.keepOffline, self.change) = (open, info, versions, copy, keepOffline, change)
        (self.upload, self.newFolder, self.editTools, self.tags, self.share, self.saveCopy, self.report) = (upload, newFolder, editTools, tags, share, saveCopy, report)
        self.restore = restore
        self.whoCanOpen = whoCanOpen
        updateOwed = false
    }

    private func meet(_ other: FolderCapabilities) -> FolderCapabilities {
        FolderCapabilities(open: open && other.open, info: info && other.info, versions: versions && other.versions, copy: copy && other.copy,
                           keepOffline: keepOffline && other.keepOffline, change: change && other.change, upload: upload && other.upload,
                           newFolder: newFolder && other.newFolder, editTools: editTools && other.editTools, tags: tags && other.tags,
                           share: share && other.share, saveCopy: saveCopy && other.saveCopy, report: report && other.report,
                           restore: restore && other.restore, whoCanOpen: whoCanOpen && other.whoCanOpen)
    }
}

extension FamilyAccess {
    /*
     * A writable family folder as it stands against the key change its family names (the web's
     * waitsForKeyChange): waiting while the folder's own key, or the key of the folder it sits in,
     * is older than the change's target. `parentKeyEpoch` nil: a top folder, under no folder.
     */
    public static func of(writable: Bool, keyEpoch: UInt64, parentKeyEpoch: UInt64?, rotationTarget: UInt64?) -> FamilyAccess {
        guard writable else { return .readOnly }
        guard let target = rotationTarget else { return .writable }
        if keyEpoch < target { return .waiting }
        if let parentKeyEpoch, parentKeyEpoch < target { return .waiting }
        return .writable
    }

    /*
     * The same for what lands in `folder`. `area`: the family folder while writable here, else nil. `held`: the folder's row as
     * this phone has it. The top folder is in no listing, so its epochs are the family's own answer's (`FamilyArea.root`). With
     * neither, `wrapped`: the epoch of it that an item in it is under.
     */
    public static func inside(_ folder: String, area: FamilyArea?, held: NodeView?, wrapped: UInt64? = nil) -> FamilyAccess {
        let row = area?.root.flatMap { $0.id.lowercased() == folder.lowercased() ? $0 : nil } ?? held
        // Nothing says its epoch: not held back for a key change it may be past (the server refuses what isn't).
        guard let keyEpoch = row?.keyEpoch ?? wrapped else { return area == nil ? .readOnly : .writable }
        let under = row?.parentId.flatMap { $0.lowercased() == row?.workspaceId.lowercased() ? nil : row?.parentKeyEpoch }
        return .of(writable: area != nil, keyEpoch: keyEpoch, parentKeyEpoch: under, rotationTarget: area?.rotation?.targetEpoch)
    }
}

/*
 * What a list outside the folder screen offers for an item (docs/folder-capabilities.md, Lists): Home, search, the Trash and
 * Shared with me each give a row its own place's capabilities. `top`: the row is the top of a share received (Shared with
 * me), with nothing of its owner's above it here: Move and Copy have no folder of that share to go to, and Move to Trash
 * would take it out of its owner's drive for everyone it is shared with, into the owner's Trash; all three are done inside
 * the shared folder. Rename and Colour (`item.change`) stay an editor's.
 */
public struct ListCapabilities: Sendable, Equatable {
    public let item: FolderCapabilities
    public let move: Bool
    public let copy: Bool
    public let trash: Bool

    public init(_ place: FolderPlace, top: Bool = false) { self.init(FolderCapabilities(place), top: top) }

    public init(_ item: FolderCapabilities, top: Bool) {
        self.item = item
        move = item.change && !top
        copy = item.copy && !top
        trash = item.change && !top
    }
}
