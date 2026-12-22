import Foundation

/* One item this account shares, with everyone it is shared with and every link to it (Shared's By me). */
public struct Outgoing: Sendable, Identifiable {
    public let id: String
    public let item: Opened?
    public let shares: [ShareView]
    public let links: [LinkView]

    /* The rows of "shared by me" as one per item, the one shared last first, by its newest share or link; its people and links in the order they were added. */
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
        func latest(_ item: Outgoing) -> Date { (item.shares.map { at($0.createdAt) } + item.links.map { at($0.createdAt) }).max() ?? .distantPast }
        return all.sorted { latest($0) > latest($1) }
    }

    /* A person as a row names them: by first name, or whole where two of the item's people share one. */
    public func name(of share: ShareView) -> String {
        guard !share.grantee.name.isEmpty else { return share.grantee.email }
        let first = Self.firstWord(share.grantee.name)
        return shares.contains { $0.grantee.id != share.grantee.id && Self.firstWord($0.grantee.name) == first } ? share.grantee.name : first
    }

    /* Whether any of its links still opens: one past its end is only there to be turned off. */
    public var linked: Bool { links.contains { Self.opens($0, now: .now) } }

    private static func opens(_ link: LinkView, now: Date) -> Bool { parseDate(link.expiresAt).map { $0 > now } ?? true }

    /*
     * Whom it is shared with, in the web's words (outgoing.ts): "Shared with Sam and Ana to view, Lee to edit, and anyone
     * with the link until 31 Jan". Only what this person shared: a folder above it, or someone else in the family, may
     * open it to more, so it never says who can open it. Past `most` people the first two are named and the rest counted.
     * A link that asks for a password is said apart from one that opens to anyone, and one past its end isn't said.
     */
    public func sharedWith(most: Int = 4, now: Date = .now, day: (Date) -> String) -> String {
        func names(_ list: [ShareView]) -> String {
            let all = list.map(name(of:))
            return all.count < 2 ? all.joined() : all.dropLast().joined(separator: ", ") + " and " + all.last!
        }
        // When the last of them ends; nothing while one has no end.
        func until(_ list: [LinkView]) -> String {
            guard !list.contains(where: { $0.expiresAt == nil }), let last = list.compactMap({ parseDate($0.expiresAt) }).max() else { return "" }
            return " until \(day(last))"
        }
        let viewers = shares.filter { $0.role != "editor" }, editors = shares.filter { $0.role == "editor" }
        let live = links.filter { Self.opens($0, now: now) }
        let open = live.filter { !$0.hasPassword }, locked = live.filter(\.hasPassword)
        var parts: [String] = []
        if shares.count > most {
            parts = ["\(shares.prefix(2).map(name(of:)).joined(separator: ", ")) and \(shares.count - 2) others"]
        } else {
            if !viewers.isEmpty { parts.append("\(names(viewers)) to view") }
            if !editors.isEmpty { parts.append("\(names(editors)) to edit") }
        }
        if !open.isEmpty { parts.append("anyone with the link" + until(open)) }
        if !locked.isEmpty { parts.append((open.isEmpty ? "anyone with the link and its password" : "anyone with the password for another link") + until(locked)) }
        guard let last = parts.last else { return links.count == 1 ? "Its link has ended" : "Its links have ended" }
        return "Shared with " + (parts.count == 1 ? last : parts.dropLast().joined(separator: ", ") + ", and " + last)
    }

    private static func firstWord(_ name: String) -> String { name.split(whereSeparator: \.isWhitespace).first.map(String.init) ?? name }
}
