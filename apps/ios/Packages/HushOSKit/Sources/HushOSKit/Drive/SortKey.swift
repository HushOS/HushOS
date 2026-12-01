import Foundation
import HushOSCore

/*
 * What a folder list is ordered by, as on the web (`sortNodesBy` in apps/web/src/lib/drive/drive.ts)
 * and Android (`sortItems`). Folders come first whichever key is chosen, as every drive does it.
 */
public enum SortKey: String, CaseIterable, Sendable {
    // The raw values are what AppStorage keeps: "modified" from before it was called "Changed".
    case name, modified, size, kind

    public var label: String {
        switch self {
        case .name: return "Name"
        case .modified: return "Changed"
        case .size: return "Size"
        case .kind: return "Kind"
        }
    }

    /* Which way a newly picked key starts: names and kinds A to Z, dates and sizes newest and largest first. */
    public var startsAscending: Bool { self == .name || self == .kind }

    /* The direction in words, as the board spells it. */
    public func direction(ascending: Bool) -> String {
        switch self {
        case .name, .kind: return ascending ? "A to Z" : "Z to A"
        case .modified: return ascending ? "Oldest first" : "Newest first"
        case .size: return ascending ? "Smallest first" : "Largest first"
        }
    }

    public func sort(_ items: [Opened], ascending: Bool) -> [Opened] {
        if self == .kind { return Self.byKind(items, ascending: ascending) }
        return items.sorted { a, b in
            if a.isFolder != b.isFolder { return a.isFolder }
            let before: Bool
            switch self {
            case .name, .kind:
                let order = a.name.localizedStandardCompare(b.name)
                if order == .orderedSame { return a.id < b.id }
                before = order == .orderedAscending
            case .modified:
                let x = a.modified ?? .distantPast, y = b.modified ?? .distantPast
                if x == y { return Opened.byName(a, b) }
                before = x < y
            case .size:
                let x = a.size ?? 0, y = b.size ?? 0
                if x == y { return Opened.byName(a, b) }
                before = x < y
            }
            return ascending ? before : !before
        }
    }

    /*
     * Files grouped by kind, the core's order (`file_kind_rank`: alphabetical by kind, Other last),
     * then by name. Reversed, the kinds go the other way and the names within each stay A to Z, as
     * on the web; folders are one kind, so a folder named "Shots.zip" stays with the folders. Each
     * name is asked of the core once, not once a comparison.
     */
    private static func byKind(_ items: [Opened], ascending: Bool) -> [Opened] {
        let ranked = items.map { item in (item: item, rank: item.isFolder ? 0 : fileKindRank(name: item.name)) }
        return ranked.sorted { a, b in
            if a.item.isFolder != b.item.isFolder { return a.item.isFolder }
            if a.rank != b.rank { return ascending ? a.rank < b.rank : a.rank > b.rank }
            let order = a.item.name.localizedStandardCompare(b.item.name)
            if order == .orderedSame { return a.item.id < b.item.id }
            return order == .orderedAscending
        }.map(\.item)
    }
}
