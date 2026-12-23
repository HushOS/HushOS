import Foundation

/*
 * Tags: flat sets an item belongs to across folders. The workspace keeps one
 * registry as a sealed document under the workspace key (tags, and which
 * items carry each), so a share's recipient learns nothing of them and
 * tagging never touches a node's envelope.
 */
public struct Tag: Codable, Sendable, Identifiable, Hashable {
    public var id: String
    public var name: String
    public var colour: String
    public init(id: String, name: String, colour: String) {
        self.id = id
        self.name = name
        self.colour = colour
    }
}

/*
 * The registry as edited here, over the document as read: `raw` is the opened JSON, kept whole, so a
 * field a newer client writes (beside `tags`, inside a tag, or in `items` under a key that is no tag)
 * survives a save from this one. `tags` and `items` are the parts this version reads and edits; `json()`
 * writes them over `raw` and leaves the rest as it was.
 */
public struct TagRegistry: Sendable, Equatable {
    public var version: Int
    public var tags: [Tag]
    /* Tag id -> the ids of the nodes carrying it. */
    public var items: [String: [String]]
    /* The document as read, serialised; empty for a registry that has none yet. */
    private var raw: Data = Data()
    /* The ids `items` speaks for: the tags as read and any made since. A key in raw `items` outside these is not ours to drop. */
    private var known: Set<String> = []

    public static let empty = TagRegistry(version: 2, tags: [], items: [:])
    /* The Ledger colours tags were first given, still read wherever a tag has one. */
    public static let presets = ["blue", "ink", "yellow", "teal", "coral"]
    /*
     * The swatches offered for a tag and the colours new tags cycle through: the ones folders offer, as their hex, in
     * the web's order and with its names (packages/drive/src/colour.ts FOLDER_COLOURS, COLOUR_NAMES).
     */
    public static let offered = ["#70adfb", "#53c48e", "#f28881", "#aa9cf7", "#00c3cb", "#e488be", "#8fbb5f", "#e99355"]
    private static let names = Dictionary(uniqueKeysWithValues: zip(offered, ["Blue", "Mint", "Coral", "Violet", "Teal", "Pink", "Lime", "Orange"]))
    /* A tag colour's name: an offered swatch's, an older tag's preset, or "Custom". */
    public static func colourName(_ colour: String) -> String {
        if let name = names[colour] { return name }
        return presets.contains(colour) ? colour.prefix(1).uppercased() + colour.dropFirst() : "Custom"
    }
    public static let maxTags = 200
    public static let maxPerNode = 16

    public init(version: Int, tags: [Tag], items: [String: [String]]) {
        self.version = version
        self.tags = tags
        self.items = items
        known = Set(tags.map(\.id))
    }

    /* Reads an opened document; a version this app doesn't know is a format it can't write back, as on the web. */
    public init(json: Data) throws {
        guard let document = try JSONSerialization.jsonObject(with: json) as? [String: Any] else { throw AuthError.message("The tag list could not be read.") }
        guard let version = document["version"] as? Int, version == 1 || version == 2 else { throw AuthError.message("The tag list was made by a newer app.") }
        struct Known: Decodable { let tags: [Tag] }
        let tags = try JSONDecoder().decode(Known.self, from: json).tags
        let rawItems = document["items"] as? [String: Any] ?? [:]
        var items: [String: [String]] = [:]
        for tag in tags { if let nodes = rawItems[tag.id] as? [String] { items[tag.id] = nodes } }
        self.init(version: 2, tags: tags, items: items)
        raw = json
    }

    /* The document to seal: what was read, with the tags and memberships as they are now. */
    public func json() throws -> String {
        var document = raw.isEmpty ? [:] : (try JSONSerialization.jsonObject(with: raw) as? [String: Any] ?? [:])
        var rawTags: [String: [String: Any]] = [:]
        for entry in document["tags"] as? [Any] ?? [] {
            if let entry = entry as? [String: Any], let id = entry["id"] as? String { rawTags[id] = entry }
        }
        document["tags"] = tags.map { tag -> [String: Any] in
            var entry = rawTags[tag.id] ?? [:]
            entry["id"] = tag.id
            entry["name"] = tag.name
            entry["colour"] = tag.colour
            return entry
        }
        var rawItems = document["items"] as? [String: Any] ?? [:]
        for id in known { rawItems[id] = nil }
        for (id, nodes) in items where !nodes.isEmpty { rawItems[id] = nodes }
        document["items"] = rawItems
        document["version"] = 2
        let data = try JSONSerialization.data(withJSONObject: document, options: [.sortedKeys, .withoutEscapingSlashes])
        return String(decoding: data, as: UTF8.self)
    }

    public func tags(of nodeId: String) -> [Tag] {
        tags.filter { items[$0.id]?.contains(nodeId) ?? false }
    }

    public func nodes(with tagId: String) -> [String] { items[tagId] ?? [] }

    /* A tag something is narrowed to, while this list still has it: one deleted (here or elsewhere) narrows nothing any more. */
    public func standing(_ tagId: String?) -> String? { tagId.flatMap { id in tags.contains { $0.id == id } ? id : nil } }

    /* A tag of this name, new or the one already here; a new one takes `colour`, else the next swatch in turn. */
    public mutating func add(name: String, colour: String? = nil) throws -> Tag {
        let clean = try TagRegistry.checkName(name)
        if let existing = tags.first(where: { $0.name.caseInsensitiveCompare(clean) == .orderedSame }) { return existing }
        guard tags.count < TagRegistry.maxTags else { throw AuthError.message("A workspace can have at most 200 tags.") }
        let tag = Tag(id: UUID().uuidString.lowercased(), name: clean, colour: colour ?? TagRegistry.offered[tags.count % TagRegistry.offered.count])
        tags.append(tag)
        known.insert(tag.id)
        return tag
    }

    public mutating func rename(_ id: String, to name: String) throws {
        let clean = try TagRegistry.checkName(name)
        guard let index = tags.firstIndex(where: { $0.id == id }) else { return }
        tags[index].name = clean
    }

    public mutating func recolour(_ id: String, to colour: String) {
        guard let index = tags.firstIndex(where: { $0.id == id }) else { return }
        tags[index].colour = colour
    }

    public mutating func remove(_ id: String) {
        tags.removeAll { $0.id == id }
        items[id] = nil
    }

    /* The same for somebody told it is on `count` items: refused while it is on more by now, as another device saved it. */
    public mutating func remove(_ id: String, count: Int) throws {
        let now = nodes(with: id).count
        guard now <= count else {
            throw AuthError.message("“\(tags.first { $0.id == id }?.name ?? "")” is on \(now == 1 ? "1 item" : "\(now) items") now. Nothing was removed.")
        }
        remove(id)
    }

    public mutating func assign(_ nodeId: String, tagIds: [String]) throws {
        guard tagIds.count <= TagRegistry.maxPerNode else { throw AuthError.message("An item can carry at most 16 tags.") }
        // A tag the node keeps keeps its place in the list, as on the web; only what changed moves.
        for tag in tags {
            var nodes = items[tag.id] ?? []
            if tagIds.contains(tag.id) { if !nodes.contains(nodeId) { nodes.append(nodeId) } } else { nodes.removeAll { $0 == nodeId } }
            if nodes.isEmpty { items[tag.id] = nil } else { items[tag.id] = nodes }
        }
    }

    /*
     * One item's tags after a person chose them, applied to the list as it is now (read again for the save): the tags
     * they turned on (in `chosen`, not in `read`, what the item carried when they started) are added, the ones they
     * turned off are taken away, and every other tag on the item stays as the list now has it, so one another member
     * added meanwhile is kept. A chosen tag the list no longer has (removed meanwhile) is not brought back.
     */
    public mutating func applyChoice(to nodeId: String, read: Set<String>, chosen: Set<String>) throws {
        let removed = read.subtracting(chosen)
        var next = tags(of: nodeId).map(\.id).filter { !removed.contains($0) }
        for tag in tags where chosen.contains(tag.id) && !read.contains(tag.id) && !next.contains(tag.id) { next.append(tag.id) }
        try assign(nodeId, tagIds: next)
    }

    static func checkName(_ name: String) throws -> String {
        let clean = name.trimmingCharacters(in: .whitespaces).split(separator: " ").joined(separator: " ")
        let points = clean.unicodeScalars.count
        guard points >= 1 else { throw AuthError.message("Enter a tag name.") }
        guard points <= 40 else { throw AuthError.message("Use a tag name of at most 40 characters.") }
        return clean
    }
}

public struct DocumentView: Codable, Sendable {
    public let kind: String
    public let version: Int
    public let envelope: String
    public let updatedAt: String
    /* As on node rows: absent means 1, anything else is a newer client's. */
    public var envelopeSuite: Int? = nil
}

/* A tag list as read, and the version the next write is based on. `fromServer`: the server gave it just now, else it is this phone's copy, for want of an answer. */
public struct TagList: Sendable {
    public var registry: TagRegistry
    public let version: Int
    public var fromServer = true
}

/*
 * The tag lists a screen shows, My files' and each family folder's, by the version the server keeps of each: a read that was
 * out while a newer one landed (a save made here, another screen's read) never shows over it.
 */
public struct TagLists: Sendable {
    private var lists: [String?: TagList] = [:]
    public init() {}

    /* `workspace`: a family folder's; nil for My files. */
    public subscript(_ workspace: String?) -> TagRegistry { lists[workspace?.lowercased()]?.registry ?? .empty }

    /* Whether a list was read for that place, an empty one included; the one kept on this phone isn't. */
    public func holds(_ workspace: String?) -> Bool { lists[workspace?.lowercased()]?.fromServer ?? false }

    /* My files' list as this phone kept it: to look at until the server's is read, which then replaces it whatever its version. */
    public mutating func showKept(_ registry: TagRegistry) {
        if !holds(nil) { lists[nil as String?] = TagList(registry: registry, version: 0, fromServer: false) }
    }
    /* The server refused the drive: nothing of it the server hasn't said is shown. */
    public mutating func dropKept() { if !holds(nil) { lists[nil as String?] = nil } }

    /* A list the server gave or took; one that is only this phone's copy is shown as that (`showKept`). */
    public mutating func show(_ list: TagList, in workspace: String?) {
        guard list.fromServer else { if workspace == nil { showKept(list.registry) }; return }
        let key = workspace?.lowercased()
        if let held = lists[key], held.fromServer, held.version > list.version { return }
        lists[key] = list
    }

    /* A family folder let go of. */
    public mutating func drop(_ workspace: String) { lists[workspace.lowercased()] = nil }
    /* Every family's: the session that read them ended. */
    public mutating func dropFamilies() { lists = lists.filter { $0.key == nil } }
}

extension DriveAPI {
    /*
     * A workspace's document, nil when the server says there is none yet. An answer without the field says nothing and is
     * no answer (every release has always sent it): read as "none", a folder's shares would end as listed nowhere.
     * `certain`: a not-found takes something away here, so only the server's own is one (DriveAPI.performData).
     */
    public func document(workspaceId: String, kind: String, certain: Bool = false) async throws -> DocumentView? {
        struct Body: Decodable {
            let document: DocumentView?
            enum CodingKeys: CodingKey { case document }
            init(from decoder: any Decoder) throws {
                let body = try decoder.container(keyedBy: CodingKeys.self)
                document = try body.decodeNil(forKey: .document) ? nil : body.decode(DocumentView.self, forKey: .document)
            }
        }
        return try await performPublic(try requestPublic("/workspaces/\(workspaceId)/documents/\(kind)"), as: Body.self, certain: certain).document
    }

    /*
     * `version` is the one this write is based on; the server refuses a stale base with `stale`. `keyVersion`: the
     * family folder's key version the envelope is sealed under, which the server must hold as the folder's current
     * one (409 `key-changed` otherwise); nil for this account's own workspace.
     */
    public func putDocument(workspaceId: String, kind: String, version: Int, envelope: String, keyVersion: UInt64? = nil) async throws -> DocumentView {
        struct Body: Decodable { let document: DocumentView }
        var body: [String: Any] = ["version": version, "envelope": envelope]
        if let keyVersion { body["keyVersion"] = keyVersion }
        return try await performPublic(try mutationPublic("/workspaces/\(workspaceId)/documents/\(kind)", method: "PUT", body: body), as: Body.self).document
    }
}

extension Vault {
    fileprivate static let tagsKind = "tags"

    /*
     * The registry `workspaceId` holds (nil: this account's own), and the version to base the next write on.
     * A family folder's list is that folder's document, sealed under its area key: opened through the area
     * ledger, under the folder's current key only: the list a key change sealed again opens, and one under a
     * replaced key (what a removed member could have written) is refused. Any other workspace (a share's)
     * has no list here: its owner's tags are theirs.
     */
    public func tags(in workspaceId: String? = nil) async throws -> TagList {
        let workspace = try await loadWorkspace()
        guard let workspaceId, workspaceId.lowercased() != workspace.workspaceId.lowercased() else { return try await ownTags(workspace.workspaceId) }
        guard isFamilyWorkspace(workspaceId) else { throw FamilyWriteError.unavailable }
        guard areaLedger.isArea(workspaceId: workspaceId) else { throw FamilyWriteError.notOpen }
        // Never kept in the mirror: what this phone holds of a family goes with the family (forgetWorkspaces).
        guard let document = try await api.document(workspaceId: workspaceId, kind: Self.tagsKind) else { return TagList(registry: .empty, version: 0) }
        if let suite = document.envelopeSuite, suite != NodeView.readableEnvelopeSuite { throw DriveAPIError.newerEnvelope }
        let json = try areaLedger.openDocument(workspaceId: workspaceId, kind: Self.tagsKind, version: UInt64(document.version),
                                               envelope: try base64urlDecode(value: document.envelope))
        return TagList(registry: try TagRegistry(json: Data(json.utf8)), version: document.version)
    }

    /* This account's own list as the sealed copy kept here has it, with nothing asked; nil without one, and once this device's copy was withdrawn. */
    public func tagsFromDevice() -> TagRegistry? {
        guard sessionEnded() == nil, let workspaceId = workspaceFromDevice()?.workspaceId,
              let document = keptTags(workspaceId)?.document else { return nil }
        return try? openTags(document, of: workspaceId).registry
    }

    private struct KeptTags: Codable {
        let envelope: String?
        let version: Int
        var envelopeSuite: Int? = nil

        /* Nil when the server had none. */
        var document: DocumentView? {
            envelope.map { DocumentView(kind: Vault.tagsKind, version: version, envelope: $0, updatedAt: "", envelopeSuite: envelopeSuite) }
        }
    }
    private static func tagsKey(_ workspaceId: String) -> String { "tags:\(workspaceId)" }

    /* The sealed copy kept here, if any. */
    private func keptTags(_ workspaceId: String) -> KeptTags? {
        mirror?.document(Self.tagsKey(workspaceId)).flatMap { try? JSONDecoder().decode(KeptTags.self, from: $0) }
    }

    private func openTags(_ document: DocumentView, of workspaceId: String) throws -> TagList {
        // Read with the copy kept here while out of reach; a save seals under the server's key alone (`saveOwnTags`).
        guard let key = displayKeyData() else { throw DriveAPIError.server(500, "Workspace not opened") }
        if let suite = document.envelopeSuite, suite != NodeView.readableEnvelopeSuite { throw DriveAPIError.newerEnvelope }
        let json = try documentOpen(
            ctx: DocumentContext(workspaceId: workspaceId, kind: Self.tagsKind, version: UInt64(document.version)),
            workspaceKey: key, envelope: try base64urlDecode(value: document.envelope)
        )
        return TagList(registry: try TagRegistry(json: Data(json.utf8)), version: document.version)
    }

    private func ownTags(_ workspaceId: String) async throws -> TagList {
        guard displayKeyData() != nil else { throw DriveAPIError.server(500, "Workspace not opened") }
        // Kept sealed in the mirror, so the registry reads without network too.
        let document: DocumentView?
        var fromServer = true
        do {
            document = try await DriveAPIError.ofDrive { try await api.document(workspaceId: workspaceId, kind: Self.tagsKind, certain: true) }
            if let data = try? JSONEncoder().encode(KeptTags(envelope: document?.envelope, version: document?.version ?? 0, envelopeSuite: document?.envelopeSuite)) {
                try? mirror?.putDocument(Self.tagsKey(workspaceId), data, gate: copyGate(familyWorkspace: nil))
            }
        } catch DriveAPIError.transport(let message) {
            guard let kept = keptTags(workspaceId) else { throw DriveAPIError.transport(message) }
            document = kept.document
            fromServer = false
        }
        var list = try document.map { try openTags($0, of: workspaceId) } ?? TagList(registry: .empty, version: 0)
        list.fromServer = fromServer
        return list
    }

    /*
     * Seals and writes the registry of `workspaceId` (nil: this account's own) one version up; a stale base is
     * reloaded and the change reapplied once. A family folder's list is written as any family write is: through
     * the family's write gate (familyTarget: refused before anything is sent while this device may not write
     * there) and sealed by the area ledger under the folder's latest key. A key change that landed meanwhile
     * (the list re-sealed under a key this device doesn't hold yet, or the folder's keys changed) is waited out
     * once: the family checked again, then the save tried again.
     */
    @discardableResult
    public func saveTags(in workspaceId: String? = nil, _ change: @Sendable (inout TagRegistry) throws -> Void) async throws -> TagList {
        let workspace = try await loadWorkspace()
        guard let workspaceId, workspaceId.lowercased() != workspace.workspaceId.lowercased() else { return try await saveOwnTags(workspace.workspaceId, change) }
        guard isFamilyWorkspace(workspaceId) else { throw FamilyWriteError.unavailable }
        do {
            return try await saveFamilyTags(workspaceId, change)
        } catch where Self.keyChangeMet(error) {
            await familyJudge?.recheck(workspaceId)
            return try await saveFamilyTags(workspaceId, change)
        }
    }

    /* The core's words for a family list not sealed under the folder's current key (a key change re-seals it). */
    static let notUnderCurrentKey = "This document is not sealed under the folder’s current key."

    /*
     * A family tag save that met a key change: the ledger's KEY_CHANGE_PENDING (the change hasn't reached this
     * device), the list not under the key this device holds as current, or a stale base that didn't settle.
     */
    static func keyChangeMet(_ error: Error) -> Bool {
        if let core = error as? CoreError {
            return [FamilyWords.keyChangePending, FamilyWords.olderWorkspaceKey, notUnderCurrentKey].contains(FamilyWords.message(of: core))
        }
        if case DriveAPIError.stale = error { return true }
        // The server holds the folder at a newer key version than the one this list was sealed under.
        if error is DocumentKeyChanged { return true }
        return false
    }

    private func saveFamilyTags(_ workspaceId: String, _ change: @Sendable (inout TagRegistry) throws -> Void) async throws -> TagList {
        try await writing {
            var attempt = 0
            while true {
                // Refused before anything is read or sent: a folder this device may not write in takes no tag.
                _ = try await familyTarget(workspaceId)
                let read = try await tags(in: workspaceId)
                var registry = read.registry
                let version = read.version
                try change(&registry)
                let sealed = try areaLedger.sealDocument(workspaceId: workspaceId, kind: Self.tagsKind, version: UInt64(version + 1), json: try registry.json())
                try await sendingIntoFamily(workspaceId)
                do {
                    _ = try await api.putDocument(workspaceId: workspaceId, kind: Self.tagsKind, version: version, envelope: base64urlEncode(bytes: sealed.envelope),
                                                  keyVersion: sealed.keyVersion)
                    return TagList(registry: registry, version: version + 1)
                } catch DriveAPIError.stale where attempt == 0 {
                    attempt += 1
                } catch DriveAPIError.server(409, _) where attempt == 0 {
                    attempt += 1
                }
            }
        }
    }

    private func saveOwnTags(_ workspaceId: String, _ change: @Sendable (inout TagRegistry) throws -> Void) async throws -> TagList {
        try await inWriteTurn { try await saveOwnTagsInTurn(workspaceId, change) }
    }

    private func saveOwnTagsInTurn(_ workspaceId: String, _ change: @Sendable (inout TagRegistry) throws -> Void) async throws -> TagList {
        guard let key = workspaceKeyData() else { throw DriveAPIError.server(500, "Workspace not opened") }
        var attempt = 0
        while true {
            let read = try await ownTags(workspaceId)
            var registry = read.registry
            let version = read.version
            try change(&registry)
            let json = try registry.json()
            let envelope = try documentSeal(
                ctx: DocumentContext(workspaceId: workspaceId, kind: Self.tagsKind, version: UInt64(version + 1)),
                workspaceKey: key, json: json
            )
            do {
                _ = try await api.putDocument(workspaceId: workspaceId, kind: Self.tagsKind, version: version, envelope: base64urlEncode(bytes: envelope))
                return TagList(registry: registry, version: version + 1)
            } catch DriveAPIError.server(409, _) where attempt == 0 {
                attempt += 1
            } catch DriveAPIError.stale where attempt == 0 {
                attempt += 1
            }
        }
    }
}

extension Vault {
    /*
     * The items of a family folder a tag in its list names, each opened in that folder only (never a row of
     * another workspace with the same id): what this session opened already, then each one's folder as the
     * parent index remembers it, then the folder walked from its top until every one is found or `limit`
     * folders were listed. An id that isn't found (deleted, or deeper than the walk went) is left out.
     */
    public func familyItems(_ ids: [String], in workspaceId: String, rootId: String, limit: Int = 200) async -> [Opened] {
        func rowStanding(_ id: String) -> RowStanding { self.standing(of: NodeRef(workspaceId: workspaceId, nodeId: id)) }
        // Held already, live or not: a trashed item (or one under a trashed folder) is found, and left out.
        func unfound() -> Set<String> { Set(ids.filter { rowStanding($0) == .absent }) }
        var missing = unfound()
        // Each remembered folder once, however many of the items it holds; the cache asked again after each.
        var asked = Set<String>()
        for id in ids where missing.contains(id) {
            guard let parent = parents[id], asked.insert(parent).inserted else { continue }
            _ = try? await children(of: parent, in: workspaceId)
            missing = unfound()
        }
        var queue = [rootId]
        var listed = 0
        while !missing.isEmpty, !queue.isEmpty, listed < limit {
            let folder = queue.removeFirst()
            listed += 1
            guard let rows = try? await children(of: folder, in: workspaceId) else { continue }
            for row in rows where row.isFolder { queue.append(row.id) }
            missing = unfound()
        }
        return ids.compactMap { id in
            if case .live(let row) = rowStanding(id) { return row }
            return nil
        }
    }
}
