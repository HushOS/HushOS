import Foundation

/* One item this account shares, with everyone it is shared with and every link to it (Shared's By me). */
public struct Outgoing: Sendable, Identifiable {
    public let id: String
    public let item: Opened?
    public let shares: [ShareView]
    public let links: [LinkView]

    /* The rows of "shared by me" as one per item, the one shared latest first; its people and links in the order they were added. */
    public static func items(_ rows: [SharedByMe]) -> [Outgoing] {
        func at(_ iso: String) -> Date { parseDate(iso) ?? .distantPast }
        var order: [String] = []
        var byItem: [String: [SharedByMe]] = [:]
        for row in rows {
            if byItem[row.node.id] == nil { order.append(row.node.id) }
            byItem[row.node.id, default: []].append(row)
        }
        let all = order.map { id in
            let list = byItem[id] ?? []
            return Outgoing(id: id, item: list.lazy.compactMap(\.item).first,
                            shares: list.compactMap(\.share).sorted { at($0.createdAt) < at($1.createdAt) },
                            links: list.compactMap(\.link).sorted { at($0.createdAt) < at($1.createdAt) })
        }
        func first(_ item: Outgoing) -> Date { (item.shares.map { at($0.createdAt) } + item.links.map { at($0.createdAt) }).min() ?? .distantPast }
        return all.sorted { first($0) > first($1) }
    }

    /* A person as a row names them: by first name, or whole where two of the item's people share one. */
    public func name(of share: ShareView) -> String {
        guard !share.grantee.name.isEmpty else { return share.grantee.email }
        let first = Self.firstWord(share.grantee.name)
        return shares.contains { $0.grantee.id != share.grantee.id && Self.firstWord($0.grantee.name) == first } ? share.grantee.name : first
    }

    /*
     * Who can open it, in the web's words (outgoing.ts): "Sam and Ana can view, Lee can edit, and anyone with the link",
     * or "Anyone with the link, until 31 Jan". A password is said only when every link asks for one. Past `most` people
     * the first two are named and the rest counted, so the sentence still reaches its end, where the link is.
     */
    public func whoCanOpen(most: Int = 4, day: (Date) -> String) -> String {
        func names(_ list: [ShareView]) -> String {
            let all = list.map(name(of:))
            return all.count < 2 ? all.joined() : all.dropLast().joined(separator: ", ") + " and " + all.last!
        }
        let viewers = shares.filter { $0.role != "editor" }, editors = shares.filter { $0.role == "editor" }
        var parts: [String] = []
        if shares.count > most {
            parts = ["\(shares.prefix(2).map(name(of:)).joined(separator: ", ")) and \(shares.count - 2) others can open it"]
        } else {
            if !viewers.isEmpty { parts.append("\(names(viewers)) can view") }
            if !editors.isEmpty { parts.append("\(names(editors)) can edit") }
        }
        guard !links.isEmpty else { return parts.joined(separator: ", and ") }
        // Open to anyone until the last of them ends; one with no end keeps it open.
        let ends = links.contains { $0.expiresAt == nil } ? nil : links.compactMap { parseDate($0.expiresAt) }.max().map(day)
        let link = "nyone with the link" + (links.allSatisfy(\.hasPassword) ? " and password" : "")
        guard !parts.isEmpty else { return "A" + link + (ends.map { ", until \($0)" } ?? "") }
        return (parts + ["and a" + link + (ends.map { " until \($0)" } ?? "")]).joined(separator: ", ")
    }

    private static func firstWord(_ name: String) -> String { name.split(whereSeparator: \.isWhitespace).first.map(String.init) ?? name }
}
