import Foundation
import HushOSCore

/*
 * Links that let whoever has them add files to a folder and see nothing of it (docs/editable-links-design.md 3), as their
 * maker's phone uses them: what the server answers and how it is asked. Making and changing one is Vault+AddLinks.swift, and
 * taking in what came Vault+TakingIn.swift. Everything sealed is the core's (`drive/add_links.rs`).
 */
public struct AddLinkView: Codable, Sendable, Identifiable, Hashable {
    /* What only its maker is served. */
    public struct Maker: Codable, Sendable, Hashable {
        /* The password it is on, from 1: every change names it. */
        public let generation: UInt64
        public let title: String
        let record: String
        /* Files not taken in yet, among all it brought that is still here; bytes as a decimal string. */
        public let waiting: Int
        public let files: Int
        public let bytes: String
    }

    @RowId public var id: String
    @RowId public var nodeId: String
    @RowId public var madeById: String
    public let hasPassword: Bool
    /* Bytes, as a decimal string; nil for no limit of its own. */
    public let spaceLimit: String?
    public let expiresAt: String
    public let lastUsedAt: String?
    public let createdAt: String
    public let maker: Maker?
}

/* What undoing one would do, as the server counted it when asked. */
public struct AddLinkUndo: Codable, Sendable, Identifiable, Hashable {
    @RowId public var linkId: String
    @RowId public var madeById: String
    /* Nil while it is live, and past its date until the server has ended it. */
    public let endedAt: String?
    /* Files that would go to the Trash, that stay because somebody changed them since, and that wait and would be deleted. */
    public let files: Int
    public let changed: Int
    public let waiting: Int
    /* When the last of those that wait came: sent back, so that none that came after is deleted. */
    public let waitingUntil: String?

    public var id: String { linkId }
}

/* A folder's live links, and what can be undone of any it has or had. */
public struct AddLinksView: Codable, Sendable, Equatable {
    public let links: [AddLinkView]
    public let undo: [AddLinkUndo]
}

/* One of the account's own, with its folder to name it. */
public struct MyAddLinkRow: Decodable, Sendable {
    public let link: AddLinkView
    public let node: NodeView

    private enum Keys: String, CodingKey { case node }
    public init(from decoder: any Decoder) throws {
        link = try AddLinkView(from: decoder)
        node = try decoder.container(keyedBy: Keys.self).decode(NodeView.self, forKey: .node)
    }
}

/* A page of what waits to be taken in, wherever it is. */
struct WaitingPage: Codable, Sendable {
    struct Link: Codable, Sendable {
        @RowId var id: String
        @RowId var workspaceId: String
        /* The folder it was sent to. */
        @RowId var nodeId: String
        let generation: UInt64
        let record: String
        /* That folder and those above it, the outermost first; and as many of them as are in the Trash. */
        let path: [String]
        let trashed: [String]
    }
    struct File: Codable, Sendable, Equatable {
        @RowId var id: String
        @RowId var linkId: String
        @RowId var objectId: String
        let keyEnvelope: String
        let body: String
        let contentSuite: UInt32
        let chunkCount: UInt64
        let contentNonce: String
        let ciphertextSize: String
        let url: String
    }
    let links: [Link]
    let files: [File]
    let after: String?
}

/* What became of one file, in the order asked. */
struct TakenInAnswer: Decodable, Sendable {
    let id: String
    let status: String
    let node: NodeView?
    let code: String?
}

/* What the server has switched on, as far as the app asks. */
struct ServerCapabilities: Decodable, Sendable {
    let addLinks: Bool?
    /* Identity version 3, and with it stand-ins for families. */
    let identityV3: Bool?
}

extension DriveAPI {
    func capabilities() async throws -> ServerCapabilities {
        try await performPublic(try requestPublic("/capabilities"), as: ServerCapabilities.self)
    }

    func addLinks(of nodeId: String, workspaceId: String) async throws -> AddLinksView {
        try await performPublic(try requestPublic("/nodes/\(nodeId)/add-links", query: [URLQueryItem(name: "workspaceId", value: workspaceId)]), as: AddLinksView.self)
    }

    /* Every one this account made that is live. */
    func myAddLinks() async throws -> [MyAddLinkRow] {
        struct Reply: Decodable { let links: [MyAddLinkRow] }
        return try await performPublic(try requestPublic("/add-links/mine"), as: Reply.self).links
    }

    private struct LinkReply: Decodable { let link: AddLinkView }

    func createAddLink(nodeId: String, body: sending [String: Any], kept: Dispatch) async throws -> AddLinkView {
        try await performPublic(try mutationPublic("/nodes/\(nodeId)/add-links", body: body), as: LinkReply.self, kept: kept).link
    }

    func updateAddLink(_ linkId: String, body: [String: Any]) async throws -> AddLinkView {
        try await performPublic(try mutationPublic("/add-links/\(linkId)", method: "PATCH", body: body), as: LinkReply.self).link
    }

    func stopAddLink(_ linkId: String, workspaceId: String) async throws {
        try await endGrant("/add-links/\(linkId)", workspaceId: workspaceId)
    }

    /* Turns it off too, if it is on. Cut off part way, asking again goes on. How many files went to the Trash. */
    func undoAddLink(_ linkId: String, workspaceId: String, waitingUntil: String?) async throws -> Int {
        struct Undone: Decodable { let trashed: Int }
        let body: [String: Any] = ["workspaceId": workspaceId, "waitingUntil": waitingUntil as Any? ?? NSNull()]
        return try await performPublic(try mutationPublic("/add-links/\(linkId)/undo", body: body), as: Undone.self).trashed
    }

    func waitingFiles(after: String?) async throws -> WaitingPage {
        try await performPublic(try requestPublic("/add-links/waiting", query: after.map { [URLQueryItem(name: "after", value: $0)] } ?? []), as: WaitingPage.self)
    }

    func takeInRequest(_ files: [[String: Any]], workspaceId: String) throws -> URLRequest {
        try mutationPublic("/add-links/waiting/take-in", body: ["workspaceId": workspaceId, "files": files])
    }
    func takeIn(_ request: URLRequest) async throws -> [TakenInAnswer] {
        struct Reply: Decodable { let results: [TakenInAnswer] }
        return try await performPublic(request, as: Reply.self).results
    }

    /* For good. One that is gone already is no failure. */
    func deleteWaiting(_ id: String, of linkId: String, workspaceId: String) async throws {
        struct Reply: Decodable { let deleted: Bool }
        _ = try await performPublic(try mutationPublic("/add-links/\(linkId)/waiting/\(id)", method: "DELETE", body: ["workspaceId": workspaceId]), as: Reply.self)
    }
}
