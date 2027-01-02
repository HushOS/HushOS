import Foundation
import HushOSCore
@testable import HushOSKit

/* For tests of something else: nobody notes what was asked for, and nothing goes into a family's folder. */
extension Vault {
    func beginBackup(in place: BackupPlace, audience: [String], _ files: [BackupFile], asking: @Sendable () throws -> Void) async throws -> [BackupBegun] {
        try await beginBackup(in: place, audience: audience, files, notes: BackupNotes(asked: { _ in }, answered: { _ in }), asking: asking)
    }
}
extension PhotoCarrier {
    func carry(_ uploadId: String, in space: String, urls: [Int: String], mobileData: Bool, for tag: String, asking: @Sendable () throws -> Void) async throws {
        try await carry(uploadId, in: space, family: false, urls: urls, mobileData: mobileData, for: tag, asking: asking)
    }
}

/*
 * Uploads in batches in front of a fake server that has the single ones, as packages/drive/src/server.ts has them (beginUploads,
 * completeUploads, attachUploads): each file as if it came alone, held to who may open its folder. `single` asks the fake's own route.
 */
final class BatchRoutes: @unchecked Sendable {
    typealias Reply = (Int, Any)
    private let single: (_ path: String, _ body: [String: Any]) -> Reply
    private let folder: (_ id: String) -> NodeView?

    /* Who may open a folder, as the server has it. A server from before the batches answers 501. */
    var audiences: [String: [String]] = [:]
    var batches = true
    /* What it says of one file instead, by its version's id as it begins and its upload's as it is completed. */
    var refuses: (String) -> String? = { _ in nil }
    /* A whole request's answer instead, by `begin-batch`, `complete-batch`, `attach-batch` or `abort`; and one done whose answer is lost. */
    var instead: (_ step: String, _ body: [String: Any]) -> Reply? = { _, _ in nil }
    var loses: (_ step: String) -> Bool = { _ in false }
    private(set) var asked: [(step: String, body: [String: Any])] = []
    /* The uploads begun and neither finished nor let go of, with what each was sent. */
    private(set) var held: [String: [String: Any]] = [:]
    private var landed: [String: [String: Any]] = [:]
    private var begun: [String: [String: Any]] = [:]
    /* The uploads whose folder changed its keys since they were begun: they take new ones, and nothing else. */
    private var forNewKeys: Set<String> = []
    /* The fake's second upload, begun under the new keys, takes the first one's place and its bytes. */
    var takesPlace: (_ second: String, _ first: String) -> Void = { _, _ in }
    /* Every request of the kind that asks nobody who may open the folder. */
    private(set) var alone = 0

    init(folder: @escaping (String) -> NodeView?, single: @escaping (String, [String: Any]) -> Reply) { (self.folder, self.single) = (folder, single) }

    func count(_ step: String) -> Int { asked.count { $0.step == step } }

    /* `rest`: the path after /api/drive. Nil for a route that is another's. */
    func answer(_ method: String, _ rest: [String], _ body: [String: Any]) throws -> Reply? {
        guard method == "POST", rest.first == "uploads", let step = rest.last else { return nil }
        if step == "abort" {
            if let instead = instead(step, body) { return instead }
            held[rest[1]] = nil
            return nil
        }
        guard step.hasSuffix("-batch") else { alone += 1; return nil }
        asked.append((step, body))
        if let instead = instead(step, body) { return instead }
        guard batches else { return (501, ["code": "unsupported", "message": "This server can’t do that yet."]) }
        let files = body[step == "begin-batch" ? "files" : "uploads"] as? [[String: Any]] ?? []
        guard (1 ... 50).contains(files.count) else { return (400, ["code": "invalid", "message": "Send between 1 and 50 files at a time."]) }
        let into = body["parentId"] as? String ?? ""
        if step == "begin-batch", folder(into) == nil { return (404, ["code": "not-found", "message": "This item no longer exists."]) }
        let results = files.map { step == "begin-batch" ? begin($0, into, body) : step == "attach-batch" ? attach($0) : complete($0) }
        if loses(step) { throw URLError(.networkConnectionLost) }
        return (200, ["results": results])
    }

    private func opens(_ folder: String, _ audience: Any?) -> Bool { uploadAudienceDigest(audience: audiences[folder] ?? []) == audience as? String }
    private func refused(_ id: String, _ code: String, _ data: [String: Any] = [:]) -> [String: Any] {
        ["id": id, "status": "refused", "code": code, "message": "No.", "data": data]
    }
    private func answered(_ id: String, _ status: String, _ reply: Reply) -> [String: Any] {
        guard reply.0 == 200, var said = reply.1 as? [String: Any] else { return refused(id, (reply.1 as? [String: Any])?["code"] as? String ?? "not-found") }
        (said["id"], said["status"]) = (id, status)
        return said
    }

    private func begin(_ file: [String: Any], _ into: String, _ body: [String: Any]) -> [String: Any] {
        let id = file["versionId"] as? String ?? ""
        if let code = refuses(id) { return refused(id, code) }
        // Begun before: the same answer, or the photo would be there twice. Whoever asks by now, and also of one that was let go of.
        if var said = begun[id] {
            if var upload = said["upload"] as? [String: Any], let made = upload["id"] as? String, held[made] == nil {
                upload["status"] = landed[made] == nil ? "aborted" : "completed"
                said["upload"] = upload
            }
            return said
        }
        guard opens(into, body["audience"]) else { return refused(id, "audience-changed", ["audience": audiences[into] ?? []]) }
        var one = file, node = file["node"] as? [String: Any] ?? [:]
        node["parentId"] = into
        (one["node"], one["workspaceId"]) = (node, body["workspaceId"])
        var said = answered(id, "begun", single("uploads", one))
        if var upload = said["upload"] as? [String: Any], let made = upload["id"] as? String {
            upload["status"] = "open"
            said["upload"] = upload
            (held[made], begun[id]) = (one, said)
        }
        return said
    }

    private func complete(_ sent: [String: Any]) -> [String: Any] {
        let id = sent["id"] as? String ?? ""
        if let code = refuses(id) { return refused(id, code) }
        if let landed = landed[id] { return landed }
        guard let begun = held[id], let node = begun["node"] as? [String: Any], let into = node["parentId"] as? String else { return refused(id, "not-found") }
        guard (sent["parts"] as? [Any])?.count == (begun["chunkCount"] as? NSNumber)?.intValue else { return refused(id, "invalid") }
        let kept: [String: Any] = ["keptUntil": "2099-01-01T00:00:00Z"]
        guard folder(into)?.keyEpoch == (node["parentKeyEpoch"] as? NSNumber)?.uint64Value else {
            forNewKeys.insert(id)
            return refused(id, "conflict", kept.merging(["conflicted": true]) { $1 })
        }
        guard opens(into, sent["audience"]) else { return refused(id, "audience-changed", kept) }
        return lands(id, single("uploads/\(id)/complete", sent))
    }
    /* Said again, it had landed before. */
    private func lands(_ id: String, _ reply: Reply) -> [String: Any] {
        let said = answered(id, "completed", reply)
        guard said["status"] as? String == "completed" else { return said }
        (held[id], landed[id]) = (nil, said.merging(["published": false]) { $1 })
        return said.merging(["published": true]) { $1 }
    }

    /* As packages/db attachUpload has it for a new file: the same version and object under a node of a new id. */
    private func attach(_ sent: [String: Any]) -> [String: Any] {
        let id = sent["id"] as? String ?? ""
        if let code = refuses(id) { return refused(id, code) }
        if let landed = landed[id] { return landed }
        guard var one = held[id], let was = one["node"] as? [String: Any] else { return refused(id, "not-found") }
        guard forNewKeys.contains(id), let attach = sent["attach"] as? [String: Any], var node = attach["node"] as? [String: Any],
              attach["mode"] as? String == "sibling", node["id"] as? String != was["id"] as? String else { return refused(id, "conflict") }
        guard let into = node["parentId"] as? String, let parent = folder(into) else { return refused(id, "not-found") }
        guard parent.keyEpoch == (node["parentKeyEpoch"] as? NSNumber)?.uint64Value else { return refused(id, "stale") }
        guard opens(into, sent["audience"]) else { return refused(id, "audience-changed") }
        node["existing"] = false
        (one["node"], one["contentKeyEnvelope"], one["versionSignature"]) = (node, attach["contentKeyEnvelope"], attach["versionSignature"])
        // One that names no key leaves none on the version, whatever its begin said.
        one["keyId"] = attach["keyId"]
        // Which asks for the ids' seeds and both signatures.
        let again = single("uploads", one)
        guard again.0 == 200, let made = ((again.1 as? [String: Any])?["upload"] as? [String: Any])?["id"] as? String else { return refused(id, "bad-signature") }
        takesPlace(made, id)
        return lands(id, single("uploads/\(id)/complete", ["parts": [Any]()]))
    }
}
