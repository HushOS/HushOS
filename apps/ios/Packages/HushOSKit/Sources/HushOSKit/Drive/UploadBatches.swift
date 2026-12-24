import Foundation
import HushOSCore

/* What the server said of one file of a batch (packages/drive/src/api.ts, UploadBegunView, UploadLandedView, UploadRefusedView). */
enum UploadSaid: Sendable {
    /* It takes parts now, or it was begun before and is past that (`open` false). */
    case begun(id: String, urls: [Int: String], expiresAt: Date?, open: Bool)
    /*
     * It is a file: this very request made it so (`published`), or an earlier one did, and it may have changed since. No node
     * for one that went for good since.
     */
    case landed(NodeView?, published: Bool)
    /* `conflicted`: the upload is held for new keys. `finishing`: it was given some while the completion before is still under way. */
    case refused(code: String, conflicted: Bool, finishing: Bool)
    /* No answer to what was asked: a word this app doesn't know, or one about another file. Nothing is taken from it. */
    case unclear
}

/* A file as it was asked to begin, by which its answer is known. */
struct UploadAsked: Sendable {
    let versionId: String
    let nodeId: String
    let chunkCount: UInt64
}

/*
 * Photos' uploads in batches: begun in one folder, finished, and given new keys. Each file is answered for itself, and the same request may be
 * sent again when its answer was lost. `audience`: who may open the folder, as the person agreed to it (`uploadAudienceDigest`).
 */
extension DriveAPI {
    private struct Answer: Decodable {
        struct Data: Decodable { let conflicted: Bool?, status: String? }
        let id: String
        let status: String
        let code: String?
        let data: Data?
        let node: NodeView?
        /* Whether it says anything of the file: one that can be read, or `null` in so many words for one that is gone. */
        let saysNode: Bool
        let published: Bool?
        let upload: UploadView?
        let parts: [PartUrl]?

        private enum Key: CodingKey { case id, status, code, data, node, published, upload, parts }
        init(from decoder: any Decoder) throws {
            let said = try decoder.container(keyedBy: Key.self)
            id = try said.decode(String.self, forKey: .id)
            status = try said.decode(String.self, forKey: .status)
            code = try said.decodeIfPresent(String.self, forKey: .code)
            data = try said.decodeIfPresent(Data.self, forKey: .data)
            // One that can't be read says nothing of its own file, and nothing against the others' of the batch.
            node = try? said.decode(NodeView.self, forKey: .node)
            saysNode = node != nil || (try? said.decodeNil(forKey: .node)) == true
            published = try? said.decode(Bool.self, forKey: .published)
            upload = try said.decodeIfPresent(UploadView.self, forKey: .upload)
            parts = try said.decodeIfPresent([PartUrl].self, forKey: .parts)
        }
    }

    func beginBatchRequest(workspaceId: String, folderId: String, audience: String, files: [[String: Any]]) throws -> URLRequest {
        try mutationPublic("/uploads/begin-batch", body: ["workspaceId": workspaceId, "parentId": folderId, "audience": audience, "files": files])
    }

    func beginUploads(_ request: URLRequest, _ files: [UploadAsked]) async throws -> [UploadSaid] {
        try await answers(request, files.map(\.versionId), "begun") { at, answer in
            // Bytes sent to another file's upload would be under a record that isn't theirs.
            guard let upload = answer.upload, upload.versionId.lowercased() == files[at].versionId.lowercased(),
                  upload.nodeId.lowercased() == files[at].nodeId.lowercased(), UInt64(exactly: upload.chunkCount) == files[at].chunkCount else { return .unclear }
            return .begun(id: upload.id, urls: Dictionary((answer.parts ?? []).map { ($0.partNumber, $0.url) }) { $1 },
                          expiresAt: parseDate(upload.expiresAt), open: upload.status == "open")
        }
    }

    func completeUploads(workspaceId: String, audience: String, uploads: [(id: String, etags: [String])]) async throws -> [UploadSaid] {
        let body: [String: Any] = ["workspaceId": workspaceId, "uploads": uploads.map { upload in
            ["id": upload.id, "audience": audience,
             "parts": upload.etags.enumerated().map { ["partNumber": $0.offset + 1, "etag": $0.element] as [String: Any] }] as [String: Any]
        }]
        return try await answers(try mutationPublic("/uploads/complete-batch", body: body), uploads.map(\.id), "completed", good: Self.landed)
    }

    private static func landed(_ at: Int, _ answer: Answer) -> UploadSaid {
        guard answer.saysNode, let published = answer.published else { return .unclear }
        return .landed(answer.node, published: published)
    }

    /* New keys, and what makes a file of it, by the upload held for them (`UploadSaid.refused`, `conflicted`). */
    func attachBatchRequest(workspaceId: String, audience: String, uploads: [(id: String, attach: [String: Any])]) throws -> URLRequest {
        try mutationPublic("/uploads/attach-batch", body: ["workspaceId": workspaceId, "uploads": uploads.map { ["id": $0.id, "audience": audience, "attach": $0.attach] as [String: Any] }])
    }
    func attachUploads(_ request: URLRequest, _ ids: [String]) async throws -> [UploadSaid] { try await answers(request, ids, "completed", good: Self.landed) }

    /* One for each that was asked, in its place, or it is no answer: a file's would be taken for another's. `word`: the one good status. */
    private func answers(_ request: URLRequest, _ ids: [String], _ word: String, good: (Int, Answer) -> UploadSaid) async throws -> [UploadSaid] {
        struct Body: Decodable { let results: [Answer] }
        let results = try await performPublic(request, as: Body.self, certain: true).results
        guard results.map({ $0.id.lowercased() }) == ids.map({ $0.lowercased() }) else { throw DriveAPIError.transport(DriveAPIError.noReply) }
        return results.enumerated().map { at, answer in
            switch answer.status {
            case "refused": .refused(code: answer.code ?? "", conflicted: answer.data?.conflicted == true, finishing: answer.data?.status == "completing")
            case word: good(at, answer)
            default: .unclear
            }
        }
    }
}
