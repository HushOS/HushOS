import CryptoKit
import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * Files' past keys as the server keeps them (packages/db/src/history.ts), for the one FakeDrive: a file's earlier versions, which
 * key each is under, the entry of each key that ended with the list that closed it, and a page of a file's history.
 */
final class PastShelf {
    struct Name: Equatable {
        let keyId: String
        let epoch: UInt64
    }
    struct Entry {
        let keyId: String
        var envelope: String?
        var keyEpoch: UInt64
        var listed: Data
        var signer: String
        var signature: String
        /* The epoch of the key the change that made it gave the file. */
        let made: UInt64
    }
    /* A file's versions before the present one, newest first. */
    var earlier: [String: [VersionView]] = [:]
    /* By version: the name of its key and that key's epoch. None for one saved by an app that didn't say. */
    var names: [String: Name] = [:]
    var entries: [String: [Entry]] = [:]
    /* Whether an account is told of every version (`whole`), and how many a page has. */
    var whole = true
    /* The file's changes, as the first page gives them. */
    var changes = 9
    /* So many pages more, then no connection for one; nil: always there. */
    var left: Int?
    var page = 100
    /* The last page names the first one as the next: the list goes round, for so many pages. */
    var rounds = 0
    var pages = 0
    /* The lists served, one for each time; and what happens after a page, by its number. */
    var lists = 0
    var afterPage: (Int) -> Void = { _ in }
    /* The rings taken; the restores sent and the first ones' refusals; and whether the server has this at all (false: one from before past keys). */
    var rings: [[String: Any]] = []
    var restores: [[String: Any]] = []
    var refusals: [(reason: String, message: String)] = []
    var served = true

    private func under(_ node: String, _ keyId: String) -> [VersionView] { (earlier[node] ?? []).filter { names[$0.id]?.keyId == keyId } }
    private func unnamed(_ node: String) -> [VersionView] { (earlier[node] ?? []).filter { names[$0.id] == nil } }
    /* The keys earlier versions are under that have no entry yet. */
    private func open(_ node: String, beside own: [Entry]) -> [String] {
        var ids: [String] = []
        for version in earlier[node] ?? [] {
            if let id = names[version.id]?.keyId, !ids.contains(id), !own.contains(where: { $0.keyId == id }) { ids.append(id) }
        }
        return ids
    }

    /*
     * A key change's work on a file, and the versions the change has to find the keys of; nil for one without a past. `before`: the
     * epoch of the key the file had, where the running change gave it one already. No test seals one of the entries it had again meanwhile.
     */
    func history(_ node: String, before: UInt64?) -> (work: [String: Any], unnamed: [VersionView])? {
        let own = entries[node] ?? []
        guard !(earlier[node] ?? []).isEmpty || !own.isEmpty else { return nil }
        let unnamed = unnamed(node)
        func of(_ own: [Entry]) -> [String: Any] {
            ["entries": own.map { entry -> [String: Any] in
                let closed: Any = entry.envelope != nil ? NSNull() : ["listed": base64urlEncode(bytes: entry.listed), "signerId": entry.signer, "signerKeyVersion": 1,
                                                                      "signature": entry.signature] as [String: Any]
                return ["keyId": entry.keyId, "keyEnvelope": entry.envelope as Any? ?? NSNull(), "keyEpoch": entry.keyEpoch,
                        "ofEpoch": under(node, entry.keyId).first.flatMap { names[$0.id]?.epoch } as Any? ?? NSNull(), "closed": closed]
            }, "open": open(node, beside: own).map { keyId -> [String: Any] in
                let listed = Self.list(under(node, keyId))
                return ["keyId": keyId, "count": listed.count / 32, "digest": Self.digest(listed), "listed": unnamed.isEmpty ? NSNull() : base64urlEncode(bytes: listed) as Any]
            }]
        }
        var work = of(own)
        work["unnamed"] = unnamed.map(\.id)
        if let before { work["before"] = of(own.filter { $0.made <= before }).merging(["keyEpoch": before]) { $1 } }
        return (work, unnamed)
    }

    /* Whether a batch signs a list in the place of one that is there: what a comparison found. */
    func putsBack(_ node: String, _ ring: [String: Any]?) -> Bool {
        ring?["fromBefore"] as? Bool != true
            && (ring?["closes"] as? [[String: Any]] ?? []).contains { close in (entries[node] ?? []).contains { $0.keyId == close["keyId"] as? String } }
    }

    /* What a batch says of a file's past, taken: nil, or why not. `fresh`: the epoch of the key it gives the file; `holder`: whether `account` manages the drive. */
    func take(_ node: NodeView, _ ring: [String: Any]?, fresh: UInt64, by account: String, holder: Bool) -> String? {
        guard history(node.id, before: nil) != nil else { return nil }
        guard let ring else { return "unsupported" }
        func all(_ name: String) -> [[String: Any]] { ring[name] as? [[String: Any]] ?? [] }
        let waiting = Set(unnamed(node.id).map(\.id))
        guard Set(all("named").compactMap { $0["versionId"] as? String }) == waiting else { return "stale" }
        // As planRing (packages/db/src/history.ts): only a manager's device leaves a key or a version unopened, or opens what was left so.
        func leftBefore(_ keyId: Any?) -> Bool { entries[node.id]?.first { $0.keyId == keyId as? String }.map { $0.envelope == nil || $0.keyEpoch != node.keyEpoch } ?? false }
        let shut = all("named").filter { !($0["key"] is [String: Any]) }.compactMap { $0["versionId"] as? String }
        if !holder, all("entries").contains(where: { !($0["keyEnvelope"] is String) != leftBefore($0["keyId"]) })
            || (earlier[node.id] ?? []).contains(where: { shut.contains($0.id) && $0.unopened != true }) { return "unsupported" }
        // From the key before the running change: what it has made of the file's past since is made anew.
        if ring["fromBefore"] as? Bool == true, let before = node.prevKeyEpoch { entries[node.id]?.removeAll { $0.made > before } }
        for at in (earlier[node.id] ?? []).indices where shut.contains(earlier[node.id]![at].id) { earlier[node.id]![at].unopened = true }
        for named in all("named") {
            if let id = named["versionId"] as? String, let key = named["key"] as? [String: Any], let keyId = key["id"] as? String, let epoch = (key["epoch"] as? NSNumber)?.uint64Value {
                names[id] = Name(keyId: keyId, epoch: epoch)
            }
        }
        let ended = open(node.id, beside: entries[node.id] ?? [])
        let closes = Dictionary(uniqueKeysWithValues: all("closes").map { ($0["keyId"] as? String ?? "", $0["signature"] as? String ?? "") })
        let envelopes = Dictionary(uniqueKeysWithValues: all("entries").map { ($0["keyId"] as? String ?? "", $0["keyEnvelope"] as? String) })
        // Every key a version is under has its entry from now on, and one that had none its list.
        guard Set(envelopes.keys) == Set((entries[node.id] ?? []).map(\.keyId) + ended), Set(closes.keys).isSuperset(of: ended),
              Set(closes.keys).isSubset(of: envelopes.keys) else { return "stale" }
        // One that has a list already gets another: only what a comparison found makes one of it.
        for at in (entries[node.id] ?? []).indices {
            guard let signature = closes[entries[node.id]![at].keyId] else { continue }
            (entries[node.id]![at].listed, entries[node.id]![at].signer, entries[node.id]![at].signature) = (Self.list(under(node.id, entries[node.id]![at].keyId)), account, signature)
        }
        for keyId in ended {
            entries[node.id, default: []].append(Entry(keyId: keyId, envelope: nil, keyEpoch: fresh, listed: Self.list(under(node.id, keyId)), signer: account,
                                                       signature: closes[keyId] ?? "", made: fresh))
        }
        for at in (entries[node.id] ?? []).indices {
            guard let envelope = envelopes[entries[node.id]![at].keyId] ?? nil else { continue }
            (entries[node.id]![at].envelope, entries[node.id]![at].keyEpoch) = (envelope, fresh)
        }
        if let current = node.currentVersion?.id, let keyId = ring["keyId"] as? String { names[current] = Name(keyId: keyId, epoch: fresh) }
        rings.append(ring)
        return nil
    }

    /*
     * As a batch of `who`'s left it that had none of the keys: `keyId`, which the file had until then, ended without its entry, and
     * with a list nobody signed. The file's present version is under `now`.
     */
    func closedUnsigned(_ node: NodeView, _ keyId: String, by who: String, now: String) {
        names[node.currentVersion!.id] = Name(keyId: now, epoch: node.keyEpoch)
        entries[node.id, default: []].append(Entry(keyId: keyId, envelope: nil, keyEpoch: node.keyEpoch, listed: Self.list(under(node.id, keyId)), signer: who,
                                                   signature: base64urlEncode(bytes: Data(repeating: 7, count: 64)), made: node.keyEpoch))
    }

    /* What a manager's comparison is served of a file's past, and its earlier versions; nil for one without. */
    func compared(_ node: String) -> (past: [String: Any], earlier: [VersionView])? {
        guard let own = entries[node], !own.isEmpty else { return nil }
        let before = earlier[node] ?? []
        return (["entries": own.map { entry -> [String: Any] in
            ["keyId": entry.keyId, "keyEnvelope": entry.envelope as Any? ?? NSNull(), "keyEpoch": entry.keyEpoch,
             "ofEpoch": under(node, entry.keyId).first.flatMap { names[$0.id]?.epoch } as Any? ?? NSNull(), "waits": true, "listed": base64urlEncode(bytes: entry.listed),
             "signerId": entry.signer, "signerKeyVersion": 1, "signature": entry.signature, "rest": ""]
        }, "kept": [Any](), "versions": before.map { ["id": $0.id, "keyId": names[$0.id]?.keyId as Any? ?? NSNull()] as [String: Any] }], before)
    }

    /* A page of a file's versions, newest first, after the version `after`. */
    func page(_ node: NodeView, after: String?, listsOnce: Bool = false, json: (VersionView) throws -> Any) throws -> [String: Any] {
        if left == 0 { throw URLError(.notConnectedToInternet) }
        left = left.map { $0 - 1 }
        let all = [node.currentVersion].compactMap(\.self) + (earlier[node.id] ?? [])
        let rest = after.flatMap { after in all.firstIndex { $0.id == after } }.map { Array(all.dropFirst($0 + 1)) } ?? all
        let some = Array(rest.prefix(page))
        pages += 1
        // Somebody saves while the list is read: one more by its next page.
        let counted: Any = whole ? changes + (rest.count < all.count ? 1 : 0) : NSNull()
        let again: Any = pages < rounds ? all[0].id : NSNull()
        let named = Set(some.compactMap { names[$0.id]?.keyId })
        // As packages/db's listHistory: a list an earlier page had is left out, for whoever says it keeps them.
        let had = listsOnce ? Set(all.prefix(all.count - rest.count).compactMap { names[$0.id]?.keyId }) : []
        defer { afterPage(pages) }
        return ["versions": try some.map { version -> [String: Any] in
            var row = try json(version) as? [String: Any] ?? [:]
            (row["current"], row["createdAt"]) = (version.id == node.currentVersion?.id, "2026-12-01T00:00:00.000Z")
            (row["keyId"], row["keyEpoch"]) = (names[version.id]?.keyId ?? NSNull(), names[version.id]?.epoch ?? NSNull())
            return row
        }, "pastKeys": (entries[node.id] ?? []).filter { named.contains($0.keyId) }.map { entry -> [String: Any] in
            if !had.contains(entry.keyId) { lists += 1 }
            return ["keyId": entry.keyId, "keyEnvelope": entry.envelope as Any? ?? NSNull(), "keyEpoch": entry.keyEpoch,
             "listed": had.contains(entry.keyId) ? NSNull() : base64urlEncode(bytes: entry.listed) as Any,
             "signer": ["id": entry.signer, "name": "Somebody", "keyVersion": 1] as [String: Any], "signature": entry.signature]
        }, "nextCursor": some.count < rest.count ? some.last!.id as Any : again, "whole": whole, "versionChanges": counted]
    }

    /* The list that closes a key: a line of 32 bytes for each signed version, in the order of the bytes (packages/db/src/signatures.ts, listedVersion). */
    private static func list(_ versions: [VersionView]) -> Data {
        versions.compactMap { version -> Data? in
            guard let signature = version.rekey?.signature ?? version.signature, let signer = version.signer?.id else { return nil }
            func of(_ value: String) -> String { digest((try? base64urlDecode(value: value)) ?? Data()) }
            let line = #"["hushos/drive/listed",1,"\#(version.id.lowercased())","\#(version.objectId.lowercased())",\#(version.contentSuite),"\#(of(version.contentKeyEnvelope))",["account","\#(signer.lowercased())"],"\#(of(signature))"]"#
            return Data(SHA256.hash(data: Data(line.utf8)))
        }.sorted { $0.lexicographicallyPrecedes($1) }.reduce(Data(), +)
    }

    private static func digest(_ bytes: Data) -> String { base64urlEncode(bytes: Data(SHA256.hash(data: bytes))) }
}
