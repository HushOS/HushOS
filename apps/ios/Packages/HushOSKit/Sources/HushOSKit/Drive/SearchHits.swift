import Foundation

/*
 * The search tab's matching, over whatever it is handed (the own catalogue and the family folders'
 * indexes, or what this phone has listed before the catalogue is built): every query word must land
 * in the name or a tag, or name the item's kind ("photos", `ItemKind`); top folders (the own drive's,
 * a family folder's) are places, not results. Folders before files, then by name (`Opened.byName`),
 * wherever an item lives, so a family folder's file ranks as an own one with the same name would.
 */
public enum SearchHits {
    public static func of(_ pool: [Opened], query: String, tags: (String) -> [String] = { _ in [] },
                          include: (Opened) -> Bool = { _ in true }) -> [Opened] {
        let words = query.lowercased().split(whereSeparator: \.isWhitespace).map(String.init)
        guard !words.isEmpty else { return [] }
        let kinds = words.map(ItemKind.named)
        let anyKind = kinds.contains { $0 != nil }
        var seen: Set<NodeRef> = []
        return pool.filter { item in
            guard item.node.parentId != nil, include(item), seen.insert(item.ref).inserted else { return false }
            let text = ([item.name] + tags(item.id)).joined(separator: " ").lowercased()
            let kind = anyKind ? ItemKind.of(item) : nil
            return zip(words, kinds).allSatisfy { word, named in text.contains(word) || (named != nil && named == kind) }
        }
        .sorted(by: Opened.byName)
    }
}

/*
 * Where a search result lives, as its row says it: "In Files" at the top of the own drive, "In Lisbon
 * 2026" below it; a family folder's item names its family, the family folder and the folders below it,
 * "In Lindqvist family › Photos › Docs", so a hit never reads as one's own. Nil when nothing says.
 * `familyRoot` answers for a family folder's top folder only (its name and its family's).
 */
public enum HitPlace {
    public static func line(of item: Opened, ownRoot: String?, name: (String) -> String?, parent: (String) -> String?,
                            familyRoot: (String) -> (name: String, family: String)?) -> String? {
        guard let first = item.node.parentId else { return nil }
        if first == ownRoot { return "In Files" }
        // Up from the item's folder to a family folder's top, if it is in one.
        var path: [String] = []
        var cursor: String? = first
        for _ in 0 ..< 256 {
            guard let id = cursor else { break }
            if let root = familyRoot(id) { return "In " + ([root.family, root.name] + path.reversed()).joined(separator: " › ") }
            guard let folder = name(id) else { break }
            path.append(folder)
            cursor = parent(id)
        }
        return name(first).map { "In \($0)" }
    }
}
