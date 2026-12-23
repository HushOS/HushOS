import Foundation

/* One item this account shares, with everyone it is shared with and every link to it (Shared's By me). */
public struct Outgoing: Sendable, Identifiable {
    public let id: String
    public let item: Opened?
    public let shares: [ShareView]
    public let links: [LinkView]
    /* Those that let people add files, which open the folder to nobody. */
    public let adding: [TitledAddLink]

    /* The rows of "shared by me" as one per item, the one shared last first, by its newest share or link; its people and links in the order they were added. */
    public static func items(_ rows: [SharedByMe], adding: [MyAddLinkEntry] = []) -> [Outgoing] {
        func at(_ iso: String) -> Date { parseDate(iso) ?? .distantPast }
        var order: [String] = []
        var byItem: [String: [SharedByMe]] = [:]
        var addsTo: [String: [MyAddLinkEntry]] = [:]
        for row in rows {
            if byItem[row.node.id] == nil { order.append(row.node.id) }
            byItem[row.node.id, default: []].append(row)
        }
        for row in adding {
            if byItem[row.node.id] == nil, addsTo[row.node.id] == nil { order.append(row.node.id) }
            addsTo[row.node.id, default: []].append(row)
        }
        let all = order.map { id in
            let list = byItem[id] ?? [], adds = addsTo[id] ?? []
            return Outgoing(id: id, item: list.lazy.compactMap(\.item).first ?? adds.lazy.compactMap(\.folder).first,
                            shares: list.compactMap(\.share).sorted { at($0.createdAt) < at($1.createdAt) },
                            links: list.compactMap(\.link).sorted { at($0.createdAt) < at($1.createdAt) },
                            adding: adds.map(\.titled).sorted { at($0.link.createdAt) < at($1.link.createdAt) })
        }
        func latest(_ item: Outgoing) -> Date {
            (item.shares.map(\.createdAt) + item.links.map(\.createdAt) + item.adding.map(\.link.createdAt)).map(at).max() ?? .distantPast
        }
        return all.sorted { latest($0) > latest($1) }
    }

    /* A person as a row names them: by first name, or whole where two of the item's people share one. */
    public func name(of share: ShareView) -> String {
        guard !share.grantee.name.isEmpty else { return share.grantee.email }
        let first = Self.firstWord(share.grantee.name)
        return shares.contains { $0.grantee.id != share.grantee.id && Self.firstWord($0.grantee.name) == first } ? share.grantee.name : first
    }

    /* Whether any of its links still opens: one past its end is only there to be turned off. */
    public var linked: Bool { links.contains { Self.opens($0.expiresAt, now: .now) } }
    /* The same, or still takes files. */
    public var anyLink: Bool { linked || adding.contains { Self.opens($0.link.expiresAt, now: .now) } }

    private static func opens(_ end: String?, now: Date) -> Bool { parseDate(end).map { $0 > now } ?? true }

    /*
     * Whom it is shared with, in the web's words (outgoing.ts): "Shared with Sam and Ana to view, Lee to edit, and anyone
     * with the link until 31 Jan". Only what this person shared: a folder above it, or someone else in the family, may
     * open it to more, so it never says who can open it. Past `most` people the first two are named and the rest counted.
     * A link that asks for a password is said apart from one that opens to anyone, and one past its end isn't said.
     * A link to add files shares nothing, so it has a sentence of its own; beside one to view, both are said there at once:
     * "Links to view, and to add files until 22 Jan".
     */
    public func sharedWith(most: Int = 4, now: Date = .now, day: (Date) -> String) -> String {
        // When the last of them ends; nothing while one has no end.
        func until(_ ends: [String?]) -> String {
            let dates = ends.compactMap { parseDate($0) }
            guard dates.count == ends.count, let last = dates.max() else { return "" }
            return " until \(day(last))"
        }
        let live = links.filter { Self.opens($0.expiresAt, now: now) }, adds = adding.map(\.link).filter { Self.opens($0.expiresAt, now: now) }
        let open = live.filter { !$0.hasPassword }.map(\.expiresAt), locked = live.filter(\.hasPassword).map(\.expiresAt)
        let addOpen = adds.filter { !$0.hasPassword }.map { Optional($0.expiresAt) }, addLocked = adds.filter(\.hasPassword).map { Optional($0.expiresAt) }

        func names(_ list: [ShareView]) -> String {
            let all = list.map(name(of:))
            return all.count < 2 ? all.joined() : all.dropLast().joined(separator: ", ") + " and " + all.last!
        }
        let viewers = shares.filter { $0.role != "editor" }, editors = shares.filter { $0.role == "editor" }
        var parts: [String] = []
        if shares.count > most {
            parts = ["\(shares.prefix(2).map(name(of:)).joined(separator: ", ")) and \(shares.count - 2) others"]
        } else {
            if !viewers.isEmpty { parts.append("\(names(viewers)) to view") }
            if !editors.isEmpty { parts.append("\(names(editors)) to edit") }
        }
        let both = !live.isEmpty && !adds.isEmpty
        if !both {
            if !open.isEmpty { parts.append("anyone with the link" + until(open)) }
            if !locked.isEmpty { parts.append((open.isEmpty ? "anyone with the link and its password" : "anyone with the password for another link") + until(locked)) }
        }
        var sentences = parts.isEmpty ? [] : ["Shared with " + Self.listed(parts)]
        if both {
            var kinds: [String] = []
            if !open.isEmpty { kinds.append("to view" + until(open)) }
            if !locked.isEmpty { kinds.append("to view with a password" + until(locked)) }
            if !addOpen.isEmpty { kinds.append("to add files" + until(addOpen)) }
            if !addLocked.isEmpty { kinds.append("to add files with a password" + until(addLocked)) }
            sentences.append("Links " + Self.listed(kinds))
        } else if !adds.isEmpty {
            var words: [String] = []
            if !addOpen.isEmpty { words.append("anyone with the link can add files" + until(addOpen)) }
            if !addLocked.isEmpty {
                words.append(addOpen.isEmpty ? "anyone with the link and its password can add files" + until(addLocked) : "anyone with the password for another link" + until(addLocked))
            }
            sentences.append(AddLinkWords.capital(words.joined(separator: ", and ")))
        }
        if sentences.isEmpty { return links.count + adding.count == 1 ? "Its link has ended" : "Its links have ended" }
        return sentences.joined(separator: ". ")
    }

    private static func listed(_ parts: [String]) -> String { parts.count == 1 ? parts[0] : parts.dropLast().joined(separator: ", ") + ", and " + parts.last! }

    private static func firstWord(_ name: String) -> String { name.split(whereSeparator: \.isWhitespace).first.map(String.init) ?? name }
}
