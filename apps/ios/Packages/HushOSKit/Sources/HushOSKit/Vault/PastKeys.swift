import Foundation
import HushOSCore

/*
 * A file's past keys in a key change (docs/version-history-design.md 4). An earlier version stays under the key it was saved with;
 * the change seals each of those keys under the file's new one, and signs which versions were under the one that ends. What of it
 * goes where is decided in the core (`rotatePastKeys`, `past-cases.json`); here is what the server says of a file's past, and what
 * is sent back.
 */
struct PastWork: Decodable, Sendable {
    struct Entry: Decodable, Sendable {
        struct Closed: Decodable, Sendable {
            let listed: String
            let signerId: String
            let signerKeyVersion: UInt64
            let signature: String
        }
        let keyId: String
        let keyEnvelope: String?
        let keyEpoch: UInt64
        let ofEpoch: UInt64?
        let closed: Closed?
    }
    struct Open: Decodable, Sendable {
        let keyId: String
        let count: UInt64
        let digest: String
        let listed: String?
    }
    struct Before: Decodable, Sendable {
        let entries: [Entry]
        let open: [Open]
        let keyEpoch: UInt64
    }
    let entries: [Entry]
    let open: [Open]
    /* Of the item's versions, those whose key the server has no name of: they stay as they are too. */
    let unnamed: [String]
    /* What the file had before the running change, where that gave it a key already. */
    let before: Before?
}

extension PastWork {
    /*
     * As the core takes it. `unnamed`: the versions so named, in the work's order. Throws for what no honest server sends: left out,
     * a past key would be lost with the change.
     */
    func history(unnamed: [RotationWorkNode.Version], fromBefore: Bool = false) throws -> FileHistory {
        FileHistory(entries: try entries.map { try $0.wire() }, open: try open.map { try $0.wire() }, unnamed: unnamed.map(\.rotating),
                    before: try before.map { FileHistoryBefore(entries: try $0.entries.map { try $0.wire() }, open: try $0.open.map { try $0.wire() }, keyEpoch: $0.keyEpoch) },
                    fromBefore: fromBefore)
    }
}

private extension PastWork.Entry {
    func wire() throws -> PastKeyEntry {
        PastKeyEntry(keyId: try base64urlDecode(value: keyId), keyEnvelope: try keyEnvelope.map { try base64urlDecode(value: $0) }, keyEpoch: keyEpoch, ofEpoch: ofEpoch,
                     closed: try closed.map {
                         PastKeyClosed(listed: try base64urlDecode(value: $0.listed), signerId: $0.signerId.lowercased(), signerKeyVersion: $0.signerKeyVersion,
                                       signature: try base64urlDecode(value: $0.signature))
                     })
    }
}

private extension PastWork.Open {
    func wire() throws -> EndingKey {
        EndingKey(keyId: try base64urlDecode(value: keyId), count: count, digest: try base64urlDecode(value: digest), listed: try listed.map { try base64urlDecode(value: $0) })
    }
}

extension RotationWorkNode.Version {
    /* An envelope that doesn't decode opens under nothing. Accounts' ids in lower case, as what is signed has them. */
    var rotating: RotatingVersion {
        RotatingVersion(versionId: id, objectId: objectId, contentSuite: contentSuite, envelope: (try? base64urlDecode(value: contentKeyEnvelope)) ?? Data(),
                        signer: signer?.id.lowercased(), signature: FamilySync.signature(signature), rekey: FamilySync.rekey(rekey), unopened: unopened == true)
    }
}

extension PastKeyRing {
    /* As the batch sends it. */
    var wire: [String: Any] {
        var wire: [String: Any] = [
            "keyId": base64urlEncode(bytes: keyId),
            "entries": entries.map { ["keyId": base64urlEncode(bytes: $0.keyId), "keyEnvelope": $0.keyEnvelope.map { base64urlEncode(bytes: $0) } as Any? ?? NSNull()] as [String: Any] },
            "closes": closes.map { ["keyId": base64urlEncode(bytes: $0.keyId), "signature": base64urlEncode(bytes: $0.signature)] },
            "named": named.map { named -> [String: Any] in
                ["versionId": named.versionId, "key": named.key.map { ["id": base64urlEncode(bytes: $0.id), "epoch": $0.epoch] as [String: Any] } as Any? ?? NSNull()]
            },
        ]
        if fromBefore { wire["fromBefore"] = true }
        return wire
    }
}

/* That this app carries files' past keys through a key change: the server refuses one that doesn't, where it keeps them. */
let knowsPastKeys = URLQueryItem(name: "pastKeys", value: "1")

/* A file's past keys in this device's walk of its own drive. */
struct OwnPast {
    let workspaceId: String
    let userId: String
    let target: UInt64
    let trusted: TrustedSigners
    let walker: IdentityKeys

    /*
     * The ring of one file, whose present key is `old` (nil where that opens for nobody) and whose new one is `fresh`. Nil when it
     * can't be made with what is here: refused, and the file waits.
     */
    func ring(of entry: RotationWorkNode, _ past: PastWork, old: Data?, fresh: Data, kept: [KeptKeys]) -> PastKeyRing? {
        guard let keys = trusted.trusted(Signer(id: userId)), let history = try? past.history(unnamed: entry.unnamed) else { return nil }
        let change = PastKeysChange(workspaceId: workspaceId, nodeId: entry.node.id, kind: entry.node.isFolder ? .folder : .file, keyEpoch: entry.node.keyEpoch, targetEpoch: target, history: history,
                                    oldKey: old, freshKey: fresh, kept: kept)
        return try? rotatePastKeys(change: change, owner: RecordReader(userId: userId.lowercased(), keys: keys), walker: walker)
    }
}

extension RotatedNode {
    /* What of it nothing here opened: links, past keys of a file, and the keys of earlier versions. */
    var unopened: Int {
        unopenedLinks.count + (ring.map { $0.entries.count { $0.keyEnvelope == nil } + $0.named.count { $0.key == nil } } ?? 0)
    }
}

extension Vault {
    /* Said to the ledger before a batch of a family folder's walk: by whom a past key's list may be signed there. */
    func sayWhoClosesKeys(in workspaceId: String, walker: IdentityKeys) async throws {
        guard let ground = try await familyJudge?.replacedGround(in: workspaceId) else { throw FamilyFailure(message: Provenance.couldNotCheck) }
        try areaLedger.usePastSigners(groupId: ground.groupId, workspaceId: workspaceId, reader: ground.reader, writers: ground.writers,
                                      keyVersion: walker.keyVersion, cache: nil)
    }
}
