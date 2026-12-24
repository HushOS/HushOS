import Foundation
import HushOSCore

/* What the server said of one file of a batch (packages/drive/src/api.ts, UploadBegunView, UploadLandedView, UploadRefusedView). */
enum UploadSaid: Sendable {
    /* It takes parts now, or it was begun before and is past that (`open` false). */
    case begun(id: String, urls: [Int: String], expiresAt: Date?, open: Bool)
    /* It is a file. No node for one that went for good since. */
    case landed(NodeView?)
    /* `conflicted`: the upload is held for new keys. */
    case refused(code: String, conflicted: Bool)
}

/*
 * Photos' uploads in batches: begun in one folder, and finished. Each file is answered for itself, and the same request may be
 * sent again when its answer was lost. `audience`: who may open the folder, as the person agreed to it (`uploadAudienceDigest`).
 */
extension DriveAPI {
    private struct Answer: Decodable {
        struct Data: Decodable { let conflicted: Bool? }
        let id: String
        let status: String
        let code: String?
        let data: Data?
        let node: NodeView?
        let upload: UploadView?
        let parts: [PartUrl]?
    }

    func beginBatchRequest(workspaceId: String, folderId: String, audience: String, files: [[String: Any]]) throws -> URLRequest {
        try mutationPublic("/uploads/begin-batch", body: ["workspaceId": workspaceId, "parentId": folderId, "audience": audience, "files": files])
    }

    func beginUploads(_ request: URLRequest, versionIds: [String]) async throws -> [UploadSaid] {
        try await answers(request, versionIds) { answer in
            guard let upload = answer.upload else { throw DriveAPIError.transport(DriveAPIError.noReply) }
            return .begun(id: upload.id, urls: Dictionary((answer.parts ?? []).map { ($0.partNumber, $0.url) }) { $1 },
                          expiresAt: parseDate(upload.expiresAt), open: upload.status == "open")
        }
    }

    func completeUploads(workspaceId: String, audience: String, uploads: [(id: String, etags: [String])]) async throws -> [UploadSaid] {
        let body: [String: Any] = ["workspaceId": workspaceId, "uploads": uploads.map { upload in
            ["id": upload.id, "audience": audience,
             "parts": upload.etags.enumerated().map { ["partNumber": $0.offset + 1, "etag": $0.element] as [String: Any] }] as [String: Any]
        }]
        return try await answers(try mutationPublic("/uploads/complete-batch", body: body), uploads.map(\.id)) { .landed($0.node) }
    }

    /* One for each that was asked, in its place, or it is no answer: a file's would be taken for another's. */
    private func answers(_ request: URLRequest, _ ids: [String], good: (Answer) throws -> UploadSaid) async throws -> [UploadSaid] {
        struct Body: Decodable { let results: [Answer] }
        let results = try await performPublic(request, as: Body.self, certain: true).results
        guard results.map({ $0.id.lowercased() }) == ids.map({ $0.lowercased() }) else { throw DriveAPIError.transport(DriveAPIError.noReply) }
        return try results.map { $0.status == "refused" ? .refused(code: $0.code ?? "", conflicted: $0.data?.conflicted == true) : try good($0) }
    }
}
