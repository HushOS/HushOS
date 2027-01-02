import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * What the server keeps of what moves and renames replace, by the rules of packages/db/src/kept.ts and kept-repair.ts, for the
 * one FakeDrive: every change numbered from the drive's one count, a write that names another number than the item's refused,
 * and each page with the folders above its items and the wrapped keys above its kept keys.
 */
final class KeptShelf {
    struct Key {
        let node: NodeView
        let by: String?
        let repaired: Bool
    }
    var head = 1
    var keys: [String: [Key]] = [:]
    var names: [String: [NodeView]] = [:]
    var steps: [String: [String: Any]] = [:]
    /* The most items a page has. */
    var page = 200
    /* Every answer is said to leave something out. */
    var cut = false
    /* Items a change gave new keys on such an answer: what is kept of them stays (kept.ts, HELD). */
    var held: Set<String> = []
    /* Pages of several items have no room for the keys kept of them: each has to be asked for by itself. */
    var crowded = false
    /* Pages asked for and confirms sent, in order: what each named. */
    var asked: [String] = []
    var confirmed: [[(id: String, changeSeq: Int)]] = []

    func next() -> Int { head += 1; return head }
    var isEmpty: Bool { keys.values.allSatisfy(\.isEmpty) && names.values.allSatisfy(\.isEmpty) }

    func keepKey(_ old: NodeView, by writer: String, owner: Bool, seen: Bool, sameKey: Bool, above: [NodeView]) {
        if owner, seen, !(keys[old.id] ?? []).contains(where: { $0.node.keyEpoch == old.keyEpoch }) { return }
        keepSteps(above)
        keys[old.id, default: []].append(Key(node: old, by: writer, repaired: owner && seen && !sameKey))
    }

    /* As an item is set aside: its envelope, with the path above it. */
    func keepFrozen(_ node: NodeView, above: [NodeView]) {
        keepSteps(above)
        keys[node.id, default: []].append(Key(node: node, by: nil, repaired: false))
    }

    func keepSteps(_ folders: [NodeView]) {
        for folder in folders {
            step(folder.id, folder.keyEpoch, folder.keyEnvelope, folder.parentId, folder.parentKeyEpoch, previous: false)
            if let envelope = folder.prevKeyEnvelope, let epoch = folder.prevKeyEpoch, let under = folder.prevParentKeyEpoch {
                step(folder.id, epoch, envelope, folder.parentId, under, previous: true)
            }
            for key in keys[folder.id] ?? [] { step(folder.id, key.node.keyEpoch, key.node.keyEnvelope, key.node.parentId, key.node.parentKeyEpoch, previous: false) }
        }
    }

    private func step(_ id: String, _ epoch: UInt64, _ envelope: String, _ parent: String?, _ under: UInt64, previous: Bool) {
        steps["\(id):\(epoch):\(envelope)"] = ["nodeId": id, "keyEpoch": epoch, "keyEnvelope": envelope, "parentId": parent ?? NSNull(), "parentKeyEpoch": under,
                                               "previous": previous]
    }

    func keepName(_ old: NodeView, by writer: String, owner: Bool, seen: Bool) {
        if owner, seen, !(keys[old.id] ?? []).contains(where: { $0.node.keyEpoch == old.keyEpoch }) { return }
        let first = !(names[old.id] ?? []).contains { $0.keyEpoch == old.keyEpoch }
        if first || old.metadataSigner?.id != writer { names[old.id, default: []].append(old) }
    }

    /* As a key change finishes: what it re-keyed has no use for keys from before, nor for names under them. */
    func rekeyed(_ node: NodeView) {
        if held.contains(node.id) { return }
        keys[node.id]?.removeAll { $0.node.keyEpoch < node.keyEpoch }
        names[node.id]?.removeAll { $0.keyEpoch < node.keyEpoch }
    }

    func needsNewKeys(_ node: NodeView) -> Bool { node.frozen == true || (keys[node.id] ?? []).contains { $0.repaired && $0.node.keyEpoch == node.keyEpoch } }

    static func ancestors(of id: String, in nodes: [String: NodeView]) -> [NodeView] {
        var out: [NodeView] = []
        var cursor = nodes[id]?.parentId
        while let current = cursor, let node = nodes[current] { out.insert(node, at: 0); cursor = node.parentId }
        return out
    }

    /* GET …/kept: the next items with anything kept, or `item` alone, with the folders and the wrapped keys above them. */
    func page(of nodes: [String: NodeView], after: String?, item: String?) throws -> [String: Any] {
        let waiting = Set(keys.filter { !$0.value.isEmpty }.keys).union(names.filter { !$0.value.isEmpty }.keys).sorted()
        let ids: [String]
        var next: String?
        if let item {
            asked.append("item:" + item)
            ids = waiting.filter { $0 == item }
        } else {
            asked.append("page:" + (after ?? ""))
            let left = waiting.filter { id in after.map { id > $0 } ?? true }
            ids = Array(left.prefix(page))
            next = ids.count < left.count ? ids.last : nil
        }
        var above: [String: NodeView] = [:]
        for id in ids {
            // And the folders their kept keys are under, where they still have the key they had.
            let former = (keys[id] ?? []).compactMap { key in key.node.parentId.flatMap { nodes[$0] }.flatMap { $0.keyEpoch == key.node.parentKeyEpoch ? $0 : nil } }
            for folder in Self.ancestors(of: id, in: nodes) + former.flatMap({ Self.ancestors(of: $0.id, in: nodes) + [$0] }) where !ids.contains(folder.id) { above[folder.id] = folder }
        }
        let short = crowded && item == nil
        let items = try ids.map { id in try view(nodes[id]!).merging(short ? ["keys": [Any]()] : [:]) { $1 } }
        return ["items": items, "above": try above.values.map(view), "steps": ids.isEmpty ? [] : Array(steps.values), "cut": cut || short,
                "nextCursor": next.map { $0 as Any } ?? NSNull()]
    }

    /* POST …/kept/look: the items named, whether or not anything is kept for them, with their versions. */
    func look(at ids: [String], of nodes: [String: NodeView]) throws -> [String: Any] {
        let items = ids.compactMap { nodes[$0] }
        var above: [String: NodeView] = [:]
        for item in items {
            let former = (keys[item.id] ?? []).compactMap { key in key.node.parentId.flatMap { nodes[$0] }.flatMap { $0.keyEpoch == key.node.parentKeyEpoch ? $0 : nil } }
            for folder in Self.ancestors(of: item.id, in: nodes) + former.flatMap({ Self.ancestors(of: $0.id, in: nodes) + [$0] }) where !ids.contains(folder.id) { above[folder.id] = folder }
        }
        return ["items": try items.map { item -> [String: Any] in
            var row = try view(item)
            row["versions"] = [item.currentVersion].compactMap(\.self).map { version -> [String: Any] in
                var sent: [String: Any] = ["id": version.id, "objectId": version.objectId, "contentSuite": version.contentSuite, "contentKeyEnvelope": version.contentKeyEnvelope,
                                           "origin": version.rekey?.origin.envelope ?? NSNull()]
                if version.unopened == true { sent["unopened"] = true }
                return sent
            }
            return row
        }, "above": try above.values.map(view), "steps": Array(steps.values), "cut": cut, "left": [String]()]
    }

    /* POST …/kept/confirm. */
    func confirm(_ items: [[String: Any]], of nodes: [String: NodeView]) -> [String: Any] {
        confirmed.append(items.map { ($0["id"] as? String ?? "", ($0["changeSeq"] as? NSNumber)?.intValue ?? 0) })
        return ["results": items.map { sent -> [String: Any] in
            let id = sent["id"] as? String ?? ""
            guard sent["everyKeptKeyIsThePresentOne"] as? Bool == true, let node = nodes[id] else { return ["id": id, "status": "refused", "reason": "not-found"] }
            if (sent["changeSeq"] as? NSNumber)?.intValue != node.changeSeq { return ["id": id, "status": "refused", "reason": "stale"] }
            if needsNewKeys(node) { return ["id": id, "status": "refused", "reason": "needs-new-keys"] }
            (keys[id], names[id]) = (nil, nil)
            return ["id": id, "status": "confirmed"]
        }]
    }

    /* A row with its nulls, as the server writes one: an encoder here leaves them out. */
    static func row(_ node: NodeView) throws -> [String: Any] {
        var row = try JSONSerialization.jsonObject(with: JSONEncoder().encode(node)) as? [String: Any] ?? [:]
        for name in ["parentId", "trashedAt", "prevKeyEnvelope", "prevKeyEpoch", "prevParentKeyEpoch", "metadataSigner"] where row[name] == nil { row[name] = NSNull() }
        row["envelopeSuite"] = node.envelopeSuite ?? 1
        return row
    }

    private func view(_ node: NodeView) throws -> [String: Any] {
        ["node": try Self.row(node), "needsNewKeys": needsNewKeys(node),
         "keys": (keys[node.id] ?? []).map { key -> [String: Any] in
             ["keyEpoch": key.node.keyEpoch, "keyEnvelope": key.node.keyEnvelope, "parentId": key.node.parentId ?? "", "parentKeyEpoch": key.node.parentKeyEpoch,
              "replacedBy": key.by.map { ["id": $0] } ?? NSNull()]
         },
         "names": (names[node.id] ?? []).map { name -> [String: Any] in
             var sent: [String: Any] = ["keyEpoch": name.keyEpoch, "metadataVersion": name.metadataVersion, "metadataEnvelope": name.metadataEnvelope, "metadataRekey": NSNull(),
                                        "metadataSigner": name.metadataSigner.map { ["id": $0.id] } ?? NSNull(), "metadataSignature": name.metadataSignature ?? NSNull()]
             if name.metadataUnopened == true { sent["unopened"] = true }
             return sent
         }]
    }
}

extension FakeDrive {
    /* Keeping from here on, every item as it is now. */
    @discardableResult
    func keeping() -> KeptShelf {
        let made = KeptShelf()
        shelf = made
        return made
    }

    enum Wrapped {
        /* The item's own key, as an honest device wraps it. */
        case honest
        /* An envelope that opens for nobody. */
        case garbage
        /* Another key, that opens. */
        case swapped(Data)
    }

    /* Someone with edit access moves `id`, the server told nothing of what they have seen. */
    func movedBy(_ who: String, _ id: String, to folder: String, _ wrapped: Wrapped = .honest) throws {
        try locked {
            guard let old = nodes[id], let parent = nodes[folder], let shelf else { return }
            let envelope: Data
            switch wrapped {
            case .garbage: envelope = try randomBytes(length: 72)
            case .honest, .swapped:
                let key: Data = if case .swapped(let other) = wrapped { other } else { try serverKey(id) }
                envelope = try nodeWrap(ctx: NodeKeyContext(workspaceId: workspace, nodeId: id, parentId: folder, parentKeyEpoch: parent.keyEpoch, keyEpoch: old.keyEpoch),
                                        parentKey: try serverKey(folder), nodeKey: key)
            }
            shelf.keepKey(old, by: who, owner: false, seen: false, sameKey: false, above: ancestors(of: id))
            nodes[id] = old.placed(folder, parentKeyEpoch: parent.keyEpoch, keyEnvelope: base64urlEncode(bytes: envelope), changeSeq: shelf.next())
        }
    }

    /* A row as `change` leaves it, by a write of no one's here: what a key change that went by an item set. */
    func mark(_ id: String, _ change: (inout NodeView) throws -> Void) throws {
        try locked {
            guard let old = nodes[id], let shelf else { return }
            var row = old.placed(old.parentId, parentKeyEpoch: old.parentKeyEpoch, keyEnvelope: old.keyEnvelope, changeSeq: shelf.next())
            try change(&row)
            nodes[id] = row
        }
    }

    /* `id` with a name nothing ever opened, and nothing kept of it. */
    func nameless(_ id: String) throws {
        try locked {
            guard let old = nodes[id], let shelf else { return }
            nodes[id] = old.placed(old.parentId, parentKeyEpoch: old.parentKeyEpoch, keyEnvelope: old.keyEnvelope, changeSeq: shelf.next(),
                                   name: (old.metadataVersion, base64urlEncode(bytes: try randomBytes(length: 300))))
        }
    }

    /* `id`'s records signed by the owner in version 2, as a newer app's: longer than version 1, and of no use without their other halves. */
    func inVersionTwo(_ id: String) throws {
        let signature = base64urlEncode(bytes: try randomBytes(length: 76))
        try mark(id) { row in
            var version = row.currentVersion
            version?.signer = Signer(id: session.userId)
            version?.signature = signature
            row = row.with(contents: version)
            row.metadataSigner = Signer(id: session.userId)
            row.metadataSignature = signature
        }
    }

    /* Someone renames `id` under the key given (its own when none), or to an envelope that opens for nobody. */
    func renamedBy(_ who: String, _ id: String, to name: String?, under key: Data? = nil) throws {
        try locked {
            guard let old = nodes[id], let shelf else { return }
            let version = old.metadataVersion + 1
            let envelope = try name.map {
                try metadataSeal(ctx: MetadataContext(workspaceId: workspace, nodeId: id, metadataVersion: version), nodeKey: try key ?? serverKey(id),
                                 metadata: NodeMetadata(name: $0, mime: nil, size: nil, modified: nil, attributes: [:]))
            } ?? randomBytes(length: 300)
            shelf.keepName(old, by: who, owner: false, seen: false)
            var renamed = old.placed(old.parentId, parentKeyEpoch: old.parentKeyEpoch, keyEnvelope: old.keyEnvelope, changeSeq: shelf.next(),
                                     name: (version, base64urlEncode(bytes: envelope)))
            renamed.metadataSigner = Signer(id: who)
            renamed.metadataSignature = nil
            nodes[id] = renamed
        }
    }

    /* A file put into `folder` by a device that holds `key` for it, at the folder's epoch: as one that saw a swapped key does. */
    func addedBy(_ who: String, to folder: String, under key: Data, name: String, id: String = UUID().uuidString.lowercased()) throws -> String {
        try locked {
            guard let parent = nodes[folder], let shelf else { throw DriveAPIError.notFound("No folder") }
            let own = try randomBytes(length: 32)
            let wrap = try nodeWrap(ctx: NodeKeyContext(workspaceId: workspace, nodeId: id, parentId: folder, parentKeyEpoch: parent.keyEpoch, keyEpoch: 1),
                                    parentKey: key, nodeKey: own)
            let sealed = try metadataSeal(ctx: MetadataContext(workspaceId: workspace, nodeId: id, metadataVersion: 1), nodeKey: own,
                                          metadata: NodeMetadata(name: name, mime: nil, size: nil, modified: nil, attributes: [:]))
            var made = NodeView(id: id, workspaceId: workspace, parentId: folder, kind: "file", keyEpoch: 1, parentKeyEpoch: parent.keyEpoch,
                                keyEnvelope: base64urlEncode(bytes: wrap), metadataVersion: 1, metadataEnvelope: base64urlEncode(bytes: sealed), currentVersion: nil,
                                trashedAt: nil, changeSeq: shelf.next(), createdAt: nil, updatedAt: nil)
            made.metadataSigner = Signer(id: who)
            nodes[id] = made
            return id
        }
    }

    /* `id` given new keys by another device's key change, its name with them. */
    func rekeyedBy(_ who: String, _ id: String) throws {
        try locked {
            guard let old = nodes[id], let folder = old.parentId, let parent = nodes[folder], let shelf else { return }
            let (named, fresh) = (MetadataContext(workspaceId: workspace, nodeId: id, metadataVersion: old.metadataVersion), try randomBytes(length: 32))
            let before = try serverKey(id)
            previousKeys[id, default: [:]][old.keyEpoch] = before
            let name = try metadataOpen(ctx: named, nodeKey: before, envelope: try base64urlDecode(value: old.metadataEnvelope))
            let wrap = try nodeWrap(ctx: NodeKeyContext(workspaceId: workspace, nodeId: id, parentId: folder, parentKeyEpoch: parent.keyEpoch, keyEpoch: old.keyEpoch + 1),
                                    parentKey: try serverKey(folder), nodeKey: fresh)
            var row = NodeView(id: id, workspaceId: workspace, parentId: folder, kind: old.kind, keyEpoch: old.keyEpoch + 1, parentKeyEpoch: parent.keyEpoch,
                               keyEnvelope: base64urlEncode(bytes: wrap), metadataVersion: old.metadataVersion,
                               metadataEnvelope: base64urlEncode(bytes: try metadataSeal(ctx: named, nodeKey: fresh, metadata: name)), currentVersion: old.currentVersion,
                               trashedAt: nil, changeSeq: shelf.next(), createdAt: old.createdAt, updatedAt: old.updatedAt)
            row.metadataSigner = Signer(id: who)
            nodes[id] = row
        }
    }

    /* `id`'s key swapped for `other` and put back by the same person: both are kept, and what is in it opens under its own. */
    func swappedAndBack(_ who: String, _ id: String, _ other: Data) throws {
        let own = try #require(currentKey(id))
        let folder = try #require(nodes[id]?.parentId)
        try movedBy(who, id, to: folder, .swapped(other))
        try movedBy(who, id, to: folder, .swapped(own))
    }

    /* `count` files in `folder`, each moved by someone else since, whose ids come before every other's: that many kept items at the front. */
    func keptInFront(_ count: Int, in folder: String, by who: String, _ wrapped: Wrapped = .honest) throws -> [String] {
        let key = try #require(currentKey(folder))
        return try (1 ... count).map { n in
            let id = try addedBy(who, to: folder, under: key, name: "\(n).txt", id: String(format: "00000000-0000-4000-8000-%012d", n))
            try movedBy(who, id, to: folder, wrapped)
            return id
        }
    }

    /* `id`'s name as these very words, under its own key: as a later app, or a careless one, could write it. */
    func worded(_ id: String, _ words: String) throws {
        try locked {
            guard let old = nodes[id], let shelf else { return }
            let sealed = try metadataWordsSeal(ctx: MetadataContext(workspaceId: workspace, nodeId: id, metadataVersion: old.metadataVersion), nodeKey: try serverKey(id),
                                               words: Data(words.utf8))
            nodes[id] = old.placed(old.parentId, parentKeyEpoch: old.parentKeyEpoch, keyEnvelope: old.keyEnvelope, changeSeq: shelf.next(),
                                   name: (old.metadataVersion, base64urlEncode(bytes: sealed)))
        }
    }

    /* `id`'s version as an earlier key change marked it, or with a content key nothing opens. */
    func spoil(_ id: String, unopened: Bool) throws {
        try mark(id) { row in
            let held = try #require(row.currentVersion)
            var version = VersionView(id: held.id, objectId: held.objectId,
                                      contentKeyEnvelope: unopened ? held.contentKeyEnvelope : base64urlEncode(bytes: try randomBytes(length: 120)),
                                      status: held.status, contentSuite: held.contentSuite, chunkCount: held.chunkCount, contentNonce: held.contentNonce,
                                      plaintextSize: nil, ciphertextSize: nil, readyAt: nil, signer: held.signer, signature: held.signature)
            if unopened { version.unopened = true }
            row = row.with(version: .some(version))
        }
    }

    /* The routes only a server that keeps has, and the feed, which says whether something is kept. Under the fake's lock. */
    func answerKept(_ request: URLRequest, parts: [String], body: Data?) throws -> (Int, Any)? {
        guard let shelf else { return nil }
        let query = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems ?? []
        func asked(_ name: String) -> String? { query.first { $0.name == name }?.value }
        switch (request.httpMethod ?? "GET", Array(parts.dropFirst(2))) {
        case ("GET", ["workspaces", workspace, "kept"]):
            return (200, try shelf.page(of: nodes, after: asked("after"), item: asked("item")))
        case ("POST", ["workspaces", workspace, "kept", "look"]):
            let items = (try JSONSerialization.jsonObject(with: body ?? Data()) as? [String: Any])?["items"] as? [String] ?? []
            looks.append(items)
            if !holds { return (403, ["code": "forbidden", "message": "Only the owner can do this."]) }
            return (200, try shelf.look(at: items, of: nodes))
        case ("POST", ["workspaces", workspace, "kept", "confirm"]):
            return (200, shelf.confirm((try JSONSerialization.jsonObject(with: body ?? Data()) as? [String: Any])?["items"] as? [[String: Any]] ?? [], of: nodes))
        case ("POST", ["workspaces", workspace, "purge-batch"]):
            // As packages/db's purgeNodes, in its order: only what is in the Trash, and still set aside at the change number named.
            let sent = (try JSONSerialization.jsonObject(with: body ?? Data()) as? [String: Any])?["frozen"] as? [[String: Any]] ?? []
            return (200, ["results": sent.map { item -> [String: Any] in
                let id = item["id"] as? String ?? ""
                func refused(_ reason: String) -> [String: Any] { ["id": id, "status": "refused", "reason": reason, "message": "It stays."] }
                guard let row = nodes[id] else { return refused("not-found") }
                guard row.trashedAt != nil else { return refused("not-trashed") }
                guard row.frozen == true, row.changeSeq == (item["changeSeq"] as? NSNumber)?.intValue else { return refused("changed") }
                nodes[id] = nil
                trashed.remove(id)
                return ["id": id, "status": "purged", "changeSeq": shelf.next()]
            }])
        case ("GET", ["workspaces", workspace, "changes"]):
            let since = asked("since").flatMap(Int.init) ?? 0
            let rows = nodes.values.filter { ($0.changeSeq ?? 0) > since }.sorted { ($0.changeSeq ?? 0, $0.id) < ($1.changeSeq ?? 0, $1.id) }
            return (200, ["changes": try rows.map { ["kind": "node", "changeSeq": $0.changeSeq ?? 0, "node": try KeptShelf.row($0)] as [String: Any] }, "nextCursor": max(since, shelf.head),
                          "hasMore": false, "resync": false, "head": shelf.head, "droppedThrough": 0, "kept": !shelf.isEmpty])
        default: return nil
        }
    }
}

extension NodeView {
    /* Without the keys before it, as a finished key change leaves it: no change of the item, so no number. */
    var unchained: NodeView {
        var row = self
        (row.prevKeyEnvelope, row.prevKeyEpoch, row.prevParentKeyEpoch) = (nil, nil, nil)
        return row
    }

    /* At the key it had before a change's batch gave it another. */
    func at(epoch: UInt64, parentKeyEpoch: UInt64, keyEnvelope: String) -> NodeView {
        var row = NodeView(id: id, workspaceId: workspaceId, parentId: parentId, kind: kind, keyEpoch: epoch, parentKeyEpoch: parentKeyEpoch, keyEnvelope: keyEnvelope,
                           metadataVersion: metadataVersion, metadataEnvelope: metadataEnvelope, currentVersion: currentVersion, trashedAt: trashedAt,
                           changeSeq: changeSeq, createdAt: createdAt, updatedAt: updatedAt)
        (row.metadataSigner, row.metadataSignature, row.metadataUnopened) = (metadataSigner, metadataSignature, metadataUnopened)
        return row
    }

    func with(contents: VersionView?) -> NodeView {
        var row = NodeView(id: id, workspaceId: workspaceId, parentId: parentId, kind: kind, keyEpoch: keyEpoch, parentKeyEpoch: parentKeyEpoch, keyEnvelope: keyEnvelope,
                           metadataVersion: metadataVersion, metadataEnvelope: metadataEnvelope, currentVersion: contents, trashedAt: trashedAt,
                           changeSeq: changeSeq, createdAt: createdAt, updatedAt: updatedAt)
        (row.metadataSigner, row.metadataSignature) = (metadataSigner, metadataSignature)
        return row
    }

    /* With `old`'s contents and whoever signed its name, which a move leaves as they were. */
    func with(recordOf old: NodeView?) -> NodeView {
        guard let old else { return self }
        var row = NodeView(id: id, workspaceId: workspaceId, parentId: parentId, kind: kind, keyEpoch: keyEpoch, parentKeyEpoch: parentKeyEpoch, keyEnvelope: keyEnvelope,
                           metadataVersion: metadataVersion, metadataEnvelope: metadataEnvelope, currentVersion: old.currentVersion, trashedAt: trashedAt,
                           changeSeq: changeSeq, createdAt: createdAt, updatedAt: updatedAt)
        row.metadataSigner = old.metadataSigner
        row.metadataSignature = old.metadataSignature
        return row
    }

    /* This row somewhere else, or under another name, as a write leaves it. */
    func placed(_ parent: String?, parentKeyEpoch: UInt64, keyEnvelope: String, changeSeq: Int, name: (version: UInt64, envelope: String)? = nil) -> NodeView {
        var row = NodeView(id: id, workspaceId: workspaceId, parentId: parent, kind: kind, keyEpoch: keyEpoch, parentKeyEpoch: parentKeyEpoch, keyEnvelope: keyEnvelope,
                           metadataVersion: name?.version ?? metadataVersion, metadataEnvelope: name?.envelope ?? metadataEnvelope, currentVersion: currentVersion,
                           trashedAt: trashedAt, changeSeq: changeSeq, createdAt: createdAt, updatedAt: updatedAt)
        row.metadataSigner = metadataSigner
        row.metadataSignature = metadataSignature
        row.prevKeyEnvelope = prevKeyEnvelope
        row.prevKeyEpoch = prevKeyEpoch
        row.prevParentKeyEpoch = prevParentKeyEpoch
        row.metadataUnopened = name == nil ? metadataUnopened : nil
        row.frozen = frozen
        return row
    }
}
