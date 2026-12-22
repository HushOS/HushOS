import Foundation
import HushOSCore

/*
 * A listed item that doesn't open on this phone: its envelope is damaged, or was sealed by a changed
 * client. It is one row's problem. The folder lists it under the web's name for it, so nothing looks
 * missing, and it is nothing else: not an `Opened`, so no key or write can take it, and what the server
 * says of it is only ever shown. Move to Trash takes one, by its id (Vault.trash); and one a key change
 * set aside is tried again, or deleted forever where a look here found nothing opens it (Vault+Looks).
 */
public struct UnreadableItem: Sendable, Identifiable, Hashable {
    /* The web's name for an item whose own doesn't open (packages/drive client.ts). */
    public static let name = "Unreadable item"

    public let id: NodeRef
    public let isFolder: Bool
    public let changed: Date?
    /* A key change went by it, since nothing opened its key (docs/drive-design.md, "Items that don't open in a key change"). */
    public let isAside: Bool
    /* A look on this phone found that nothing opens it as it is now. */
    public let opensNowhere: Bool
    /* What a look that found nothing goes by: the item as it was then. */
    let changeSeq: Int?

    init(_ node: NodeView, opensNowhere: Bool = false) {
        (id, isFolder, changed) = (node.ref, node.isFolder, parseDate(node.updatedAt))
        (isAside, self.opensNowhere, changeSeq) = (node.frozen == true, opensNowhere, node.changeSeq)
    }

    /* Folders first, as a list has them, then the newest; the id breaks ties so the order holds between loads. */
    static func inOrder(_ a: UnreadableItem, _ b: UnreadableItem) -> Bool {
        if a.isFolder != b.isFolder { return a.isFolder }
        let (x, y) = (a.changed ?? .distantPast, b.changed ?? .distantPast)
        return x != y ? x > y : a.id.nodeId < b.id.nodeId
    }
}

/* What a folder holds: the items that open here, sorted folders first, and those that don't. */
public struct FolderContents: Sendable {
    public var items: [Opened]
    public var unreadable: [UnreadableItem]
    /* Where the folders made here and held for this listing stood as it was read (`ConfirmedFolders.merge`). */
    public var held: [NodeRef: RowStanding]

    public init(items: [Opened] = [], unreadable: [UnreadableItem] = [], held: [NodeRef: RowStanding] = [:]) {
        (self.items, self.unreadable, self.held) = (items, unreadable, held)
    }
}

/*
 * A folder was copied without some of what is in it, because that didn't open here. Thrown once
 * everything else was copied, so a copy is never reported complete when it isn't.
 */
public struct ItemsLeftOut: WordedError, Equatable {
    let folder: String
    let count: Int

    public init(of folder: String, count: Int) { (self.folder, self.count) = (folder, count) }

    public var errorDescription: String? {
        count == 1 ? "One item in “\(folder)” can’t be read here, so it wasn’t copied. Everything else was."
            : "\(count) items in “\(folder)” can’t be read here, so they weren’t copied. Everything else was."
    }

    /*
     * `each` for every child of `folder`. One that doesn't open, or left something of its own out, is counted and the
     * next goes on; any other failure (no answer, no room, a key change on its way) stops the copy as it always did.
     */
    public static func copying(_ contents: FolderContents, of folder: String, isolation: isolated (any Actor)? = #isolation,
                               each: (Opened) async throws -> Void) async throws {
        var count = contents.unreadable.count
        for child in contents.items {
            do { try await each(child) } catch let left as ItemsLeftOut { count += left.count } catch where Damage.explains(error) { count += 1 }
        }
        if count > 0 { throw ItemsLeftOut(of: folder, count: count) }
    }
}

/*
 * Whether an error is about the one row it came from: an envelope that doesn't open under its key, a
 * name the core refuses in it, a row sealed in a later format. The core's other refusals (a family
 * held back until it is checked again, a key this phone doesn't hold yet) say nothing about the row:
 * they would be said of every row beside it, and stay the folder's failure.
 */
enum Damage {
    static func explains(_ error: Error) -> Bool {
        switch error {
        case DriveAPIError.newerEnvelope, CoreError.Sealed: true
        // The row's own wrapped key, cut short: the core refuses its length before it tries it.
        case CoreError.Input(let message): message.hasPrefix("keyEnvelope must be ")
        default: false
        }
    }

    /* `body` reads only what one row holds, so whatever the core refuses in it (a length, a suite) is that row's. */
    static func ofRow<T>(_ body: () throws -> T) throws -> T {
        do { return try body() } catch CoreError.Input(let message) { throw CoreError.Sealed(message: message) }
    }
}
