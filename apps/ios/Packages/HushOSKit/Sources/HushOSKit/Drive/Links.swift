import Foundation
import HushOSCore

/* A link as the owner sees it: what `GET /api/drive/nodes/:id/links` lists. */
public struct LinkView: Codable, Sendable, Identifiable, Hashable {
    public let id: String
    public let keyEpoch: UInt64
    public let secretEnvelope: String?
    public let hasPassword: Bool
    public let expiresAt: String?
    public let useCount: Int
    public let lastUsedAt: String?
    public let createdAt: String
    /* How the link's key is derived; anything but the current version is refused (see `LinkKdf`). */
    public var kdfVersion: Int? = nil
    /* In a family folder: who made it, or nil. */
    public var sharedById: String? = nil
    /* In a family folder: its record's digest, as the folder's list holds it. */
    public var recordDigest: String? = nil
    /* In a family folder: its record as served, which an end derives the digest from. */
    public var record: SharedWithMeView.Record? = nil
    /* Past its end by the server's clock: it opens nothing any more. */
    public var ended: Bool? = nil
}

/*
 * Links are made with one key derivation (`linkKdfVersion()` in the core); a link the
 * server says was made another way is not opened, shown or sealed again, since the same
 * secret under an older derivation is weaker than what the owner thinks they handed out.
 */
public enum LinkKdf {
    public static let older = "This link is too old. Ask for a new one."

    /* Absent counts as older: a server that does not say predates the current derivation. */
    public static func check(_ version: Int?) throws {
        guard let version, version == Int(linkKdfVersion()) else { throw DriveAPIError.server(400, older) }
    }
}

struct LinksResponse: Codable, Sendable { let links: [LinkView] }
struct LinkResponse: Codable, Sendable {
    let link: LinkView
    /* A new link's: the item's change number since (`OwnGrants`). A server from before says none. */
    let changeSeq: Int?
}

/* What the server hands a visitor for a token: enough to open the root with the fragment secret. */
public struct OpenedLink: Codable, Sendable {
    public struct Link: Codable, Sendable {
        public let id: String
        public let workspaceId: String
        public let keyEpoch: UInt64
        public let hasPassword: Bool
        public let linkSalt: String
        public let linkEnvelope: String
        public let expiresAt: String?
        public var kdfVersion: Int? = nil
    }
    public let link: Link
    public let node: NodeView
}

extension DriveAPI {
    public func links(of nodeId: String, workspaceId: String) async throws -> [LinkView] {
        try await performPublic(try requestPublic("/nodes/\(nodeId)/links", query: [URLQueryItem(name: "workspaceId", value: workspaceId)]), as: LinksResponse.self).links
    }

    /* With `versionId`, for that version alone on its own route, as createShare: a server from before answers 404. */
    func createLink(nodeId: String, versionId: String? = nil, changeSeq: Int? = nil, body: sending [String: Any], kept: Dispatch) async throws -> LinkResponse {
        var body = body
        body["changeSeq"] = changeSeq
        let path = versionId.map { "/nodes/\(nodeId)/versions/\($0)/links" } ?? "/nodes/\(nodeId)/links"
        return try await performPublic(try mutationPublic(path, body: body), as: LinkResponse.self, kept: kept)
    }

    public func revokeLink(_ linkId: String, workspaceId: String) async throws {
        try await endGrant("/links/\(linkId)", workspaceId: workspaceId)
    }
}

/*
 * The routes that need no session: what a visitor with a link, or anyone
 * filing a report, talks to. Same client header, no cookie; a link's token
 * goes in the `x-link-token` header (the server answers 410 to the old path
 * form), and its replies carry no signers or signatures.
 */
public final class PublicAPI: Sendable {
    public let origin: String
    private let http: URLSession

    /* `configuration` is for tests; the app talks over an ephemeral session, no cookies or cache kept. */
    public init(origin: String, configuration: URLSessionConfiguration = .ephemeral) {
        self.origin = origin
        http = URLSession(configuration: configuration)
    }

    /* The header a link's token travels in, never the path: proxies log paths. */
    static let linkTokenHeader = "x-link-token"

    private func request(_ path: String, query: [URLQueryItem] = [], token: String? = nil) throws -> URLRequest {
        guard var components = URLComponents(string: origin + "/api/drive" + path) else { throw DriveAPIError.server(500, "Bad API path") }
        if !query.isEmpty { components.queryItems = query }
        guard let url = components.url else { throw DriveAPIError.server(500, "Bad API path") }
        var request = URLRequest(url: url)
        request.httpShouldHandleCookies = false
        request.setValue(DriveAPI.clientHeader, forHTTPHeaderField: "HushOS-Client")
        request.setValue(origin, forHTTPHeaderField: "Origin")
        if let token { request.setValue(token, forHTTPHeaderField: Self.linkTokenHeader) }
        request.timeoutInterval = 30
        return request
    }

    private func perform<T: Decodable>(_ request: URLRequest, as type: T.Type) async throws -> T {
        let (data, response): (Data, URLResponse)
        do {
            (data, response) = try await http.data(for: request)
        } catch {
            throw DriveAPI.noAnswer(error)
        }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200 ..< 300).contains(status) else {
            let message = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["message"] as? String
            if status == 404 { throw DriveAPIError.notFound(message ?? "This link no longer works.") }
            throw DriveAPIError.server(status, message ?? "Request failed")
        }
        return try JSONDecoder().decode(type, from: data)
    }

    func post<T: Decodable>(_ path: String, body: [String: Any], as type: T.Type) async throws -> T {
        var request = try request(path)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        return try await perform(request, as: type)
    }

    public func openLink(token: String) async throws -> OpenedLink {
        try await perform(try request("/links/open", token: token), as: OpenedLink.self)
    }

    public func linkChildren(token: String, nodeId: String, after: String?) async throws -> Listing {
        let query = after.map { [URLQueryItem(name: "after", value: $0)] } ?? []
        return try await perform(try request("/links/nodes/\(nodeId)/children", query: query, token: token), as: Listing.self)
    }

    public func linkVersionURL(token: String, versionId: String) async throws -> VersionURL {
        try await perform(try request("/links/versions/\(versionId)/url", token: token), as: VersionURL.self)
    }

    public func linkThumbnails(token: String, versionIds: [String]) async throws -> ThumbnailUrls {
        try await perform(try request("/links/thumbnails", query: [URLQueryItem(name: "versions", value: versionIds.joined(separator: ","))], token: token), as: ThumbnailUrls.self)
    }

    public func range(_ url: URL, _ range: ByteRange) async throws -> Data {
        var request = URLRequest(url: url)
        request.setValue("bytes=\(range.start)-\(range.end)", forHTTPHeaderField: "Range")
        request.timeoutInterval = 120
        let (data, response): (Data, URLResponse)
        do {
            (data, response) = try await http.data(for: request)
        } catch {
            throw DriveAPI.noAnswer(error)
        }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard status == 206 || status == 200 else { throw DriveAPIError.server(status, "Range request failed") }
        return data
    }
}

/* A link as made: what GrantUnrecorded carries for one. */
public struct MadeLink: Sendable {
    public let link: LinkView
    public let url: URL
}

extension Vault {
    /* The links the owner made for this item. */
    public func links(for item: Opened) async throws -> [LinkView] {
        try await api.links(of: item.id, workspaceId: item.node.workspaceId)
    }

    /*
     * Mints a link for an item this account holds the key of, and returns the URL to hand out.
     * With `expectedVersionId` (a cleaned photo's), the server makes it only while that is the file's current and only
     * readable version; a server from before refuses it outright. A link made whose note in the ledger failed throws
     * GrantUnrecorded with the link and its URL; from a family folder, one made but not on the folder's list throws
     * FamilySharesUnlisted (docs/family-sharing-design.md 2).
     */
    public func createLink(for item: Opened, password: String?, expiresAt: Date?, expectedVersionId: String? = nil) async throws -> (link: LinkView, url: URL) {
        try await asShown(item) { item in
            if isFamilyWorkspace(item.node.workspaceId) {
                return try await createFamilyLink(for: item, password: password, expiresAt: expiresAt, expectedVersionId: expectedVersionId)
            }
            // The own drive's key, taken in the write's turn: never from rows half opened, or from this device's copy alone.
            return try await inWriteTurn { try await createOwnLink(for: item, password: password, expiresAt: expiresAt, expectedVersionId: expectedVersionId) }
        }
    }

    private func createOwnLink(for item: Opened, password: String?, expiresAt: Date?, expectedVersionId: String? = nil) async throws -> (link: LinkView, url: URL) {
        try refuseFamilyWrite(item.node.workspaceId)
        guard let nodeKey = nodeKey(of: item) else { throw notOpened() }
        let made = try mint(.link, in: item.node.workspaceId)
        let ctx = LinkContext(workspaceId: item.node.workspaceId, nodeId: item.id, keyEpoch: item.node.keyEpoch, linkId: made.id)
        let created = try linkCreate(ctx: ctx, nodeKey: nodeKey, password: password)
        let body = Self.linkBody(ctx, seed: made.seed, created: created, expiresAt: expiresAt)
        guard let url = URL(string: try linkUrl(origin: session.origin, token: created.token, secret: created.secret)) else {
            throw DriveAPIError.server(500, "Bad link URL")
        }
        try Task.checkCancellation()
        let kept = DriveAPI.Dispatch()
        let link: LinkView
        do {
            link = try await sendLink(of: item, versionId: expectedVersionId, body: body, kept: kept)
        } catch {
            throw Self.unmade(error, kept, heldTo: expectedVersionId)
        }
        // The ledger is what a rotation re-seals links from; one missing from it dies at the next rotation.
        do {
            try await noteGrant { $0.addLink(ctx.linkId, node: item.id) }
        } catch {
            throw GrantUnrecorded(granted: MadeLink(link: link, url: url), reason: error.localizedDescription)
        }
        return (link, url)
    }

    private static func linkBody(_ ctx: LinkContext, seed: String, created: CreatedLink, expiresAt: Date?) -> [String: Any] {
        var body: [String: Any] = [
            "workspaceId": ctx.workspaceId, "linkId": ctx.linkId, "linkIdSeed": seed, "token": created.token, "keyEpoch": ctx.keyEpoch,
            "linkEnvelope": created.linkEnvelope, "linkSalt": created.linkSalt, "secretEnvelope": created.secretEnvelope,
            "hasPassword": created.hasPassword, "expiresAt": NSNull(),
        ]
        if let expiresAt { body["expiresAt"] = ISO8601DateFormatter().string(from: expiresAt) }
        return body
    }

    /*
     * A link from a family folder (docs/family-sharing-design.md 2): its record signed first (refused unless the
     * family's setting allows this account), sealed under the node's key as the ledger holds it, with a password and
     * end date as in My files; then the record's digest added to the folder's list. Held to `expectedVersionId` as theirs is.
     */
    private func createFamilyLink(for item: Opened, password: String?, expiresAt: Date?, expectedVersionId: String?) async throws -> (link: LinkView, url: URL) {
        let workspaceId = item.node.workspaceId
        try await requireFamilySharing(workspaceId)
        // All that can fail comes before the link is made: after it, only the list is left, and that is said as unlisted.
        let (link, url, toList) = try await writing { () async throws -> (LinkView, URL, FamilyToList) in
            guard try await familyTarget(workspaceId) else { throw FamilyWriteError.notOpen }
            let made = try mint(.link, in: workspaceId)
            let record = try areaLedger.familyShareRecord(workspaceId: workspaceId, nodeId: item.id, grantee: .link(linkId: made.id), role: .viewer, granter: try await listedKeys(workspaceId))
            let nodeKey = try await writableKey(of: item)
            let ctx = LinkContext(workspaceId: workspaceId, nodeId: item.id, keyEpoch: item.node.keyEpoch, linkId: made.id)
            let created = try linkCreate(ctx: ctx, nodeKey: nodeKey, password: password)
            let grantee = try linkGrantee(linkId: made.id)
            guard let url = URL(string: try linkUrl(origin: session.origin, token: created.token, secret: created.secret)) else {
                throw DriveAPIError.server(500, "Bad link URL")
            }
            try await sendingIntoFamily(workspaceId)
            // The last moment a stop can still mean nothing was granted, as in My files.
            try Task.checkCancellation()
            let kept = DriveAPI.Dispatch()
            do {
                let (link, toList) = try await grantInFamily(record, in: workspaceId, nodeId: item.id, grantee: grantee, kept: kept) {
                    var body = Self.linkBody(ctx, seed: made.seed, created: created, expiresAt: expiresAt)
                    body["record"] = Self.wire(record)
                    return try await sendLink(of: item, versionId: expectedVersionId, body: body, kept: kept)
                }
                return (link, url, toList)
            } catch {
                throw Self.unmade(error, kept, heldTo: expectedVersionId)
            }
        }
        try await listMade(toList)
        return (link, url)
    }

    /* The key a link of `item` was sealed under at `epoch`: the ledger's in a family folder (no family key is kept here), else the vault's (as before). */
    func linkKey(of item: Opened, at epoch: UInt64) -> Data? {
        if isFamilyWorkspace(item.node.workspaceId) { return areaLedger.keyAtEpoch(workspaceId: item.node.workspaceId, nodeId: item.id, epoch: epoch) }
        return nodeKey(of: item)
    }

    /* The URL of an existing link, from the owner's sealed copy of its secret. */
    public func linkURL(_ link: LinkView, for item: Opened) throws -> URL? {
        guard let nodeKey = linkKey(of: item, at: link.keyEpoch), let sealed = link.secretEnvelope else { return nil }
        try LinkKdf.check(link.kdfVersion)
        let ctx = LinkContext(workspaceId: item.node.workspaceId, nodeId: item.id, keyEpoch: link.keyEpoch, linkId: link.id)
        let owned = try linkSecretOpen(ctx: ctx, nodeKey: nodeKey, envelope: try base64urlDecode(value: sealed))
        return URL(string: try linkUrl(origin: session.origin, token: base64urlEncode(bytes: owned.token), secret: base64urlEncode(bytes: owned.secret)))
    }

    /* Out of the ledger first, so the rotation that follows never seals it again. In a family folder: ended, then off its list. */
    public func revokeLink(_ link: LinkView, for item: Opened) async throws {
        if isFamilyWorkspace(item.node.workspaceId) {
            try await endFamilyShare(FamilyShareRow(id: link.id, workspaceId: item.node.workspaceId, nodeId: item.id, createdAt: link.createdAt, sharedBy: nil,
                                                    recordDigest: link.recordDigest, record: link.record))
            return
        }
        // In a write's turn, its key change written down first, as for a share.
        try await inWriteTurn {
            var held = false
            try await updateSettings {
                held = $0.ledger.holdsLink(link.id, node: item.id)
                $0.ledger.removeLink(link.id)
            }
            let owed = rotationsOwed.add(item.id, in: item.node.workspaceId)
            do {
                // Nil: over already, stopped by another device, as a server from before `ended` says it. That one may have left the
                // keys as they were, so the change is owed all the same.
                _ = try await unlessGone(in: item.node.workspaceId) { [api] in try await api.revokeLink(link.id, workspaceId: item.node.workspaceId) }
            } catch {
                // Refused, so it still opens: back in, as a share is.
                if !Self.endMayHaveLanded(error) {
                    rotationsOwed.remove([owed])
                    if held { _ = try? await updateSettings { $0.ledger.addLink(link.id, node: item.id) } }
                }
                guard Self.endMayHaveLanded(error) else { throw error }
                throw StopUnanswered(stopped: .link, item: item.id, name: item.name)
            }
        }
    }
}

/* What a link opens is itself damaged, its key and password being right. */
public struct LinkItemUnreadable: WordedError {
    public init() {}
    public var errorDescription: String? { "This item could not be opened. It may be damaged." }
}

/*
 * A visitor's view through one link: the root opened with the fragment secret
 * (and the password when the link has one), every node below it under the
 * usual node keys, and content by the link's own download routes.
 */
public actor LinkVault {
    public let api: PublicAPI
    public let token: String
    private let secret: String
    private var link: OpenedLink?
    /* The one that opened it last, in memory for as long as somebody looks at the link: one for every opening of it (`anew`). */
    private let typed: Typed
    private actor Typed {
        private var password: String?
        /* The sealing it did not open, so it isn't tried there again: each try takes its time. */
        private var refused: String?
        var last: (password: String?, refused: String?) { (password, refused) }
        /* Not what was typed on a page that was left before it opened anything. */
        func opened(with password: String?) { if !Task.isCancelled { (self.password, refused) = (password, nil) } }
        /* Another may have opened the link meanwhile. */
        func refused(_ password: String?, by envelope: String) { if self.password == password { refused = envelope } }
    }
    private var nodeKeys: [String: Data] = [:]
    private var opened: [String: Opened] = [:]

    public init(origin: String, url: String) throws { try self.init(api: PublicAPI(origin: origin), url: url) }

    init(api: PublicAPI, url: String) throws {
        let parts = try linkParse(url: url)
        self.api = api
        token = parts.token
        secret = parts.secret
        typed = Typed()
    }

    private init(as other: LinkVault) { (api, token, secret, typed) = (other.api, other.token, other.secret, other.typed) }

    /*
     * The link asked for and opened anew, its rows and keys as they are now, in a vault of its own: this one goes on for who
     * still reads from it. Without a root, the link wants a password that this one doesn't have.
     */
    public func anew() async throws -> (vault: LinkVault, root: Opened?) {
        let vault = LinkVault(as: self), fetched = try await vault.load(), locked = fetched.link.hasPassword
        // Sealed as it was: the key is the one worked out of the password before.
        if let link, link.node.id == fetched.node.id, link.link.linkEnvelope == fetched.link.linkEnvelope, let key = nodeKeys[fetched.node.id] {
            return (vault, try await vault.open(fetched.node, key: key))
        }
        let (password, refused) = await typed.last
        if locked, password == nil || refused == fetched.link.linkEnvelope { return (vault, nil) }
        do { return (vault, try await vault.open(password: locked ? password : nil)) } catch where locked && !(error is LinkItemUnreadable) {
            await typed.refused(password, by: fetched.link.linkEnvelope)
            return (vault, nil)
        }
    }

    public func item(_ id: String) -> Opened? { opened[id] }

    /* Whether the link wants a password; fetches the link once. */
    public func needsPassword() async throws -> Bool {
        try await load().link.hasPassword
    }

    private func load() async throws -> OpenedLink {
        if let link { return link }
        let fetched = try await api.openLink(token: token)
        try LinkKdf.check(fetched.link.kdfVersion)
        guard fetched.node.workspaceId.lowercased() == fetched.link.workspaceId.lowercased() else {
            throw DriveAPIError.server(400, "This link doesn’t match what it opens.")
        }
        try fetched.node.checkEnvelopeSuite()
        link = fetched
        return fetched
    }

    public func rootId() async throws -> String { try await load().node.id }

    /*
     * Opens the root: the node key from the secret and password, then its name. Only the key's own
     * refusal can be a wrong password. With the key opened, a name that doesn't open under it is the
     * item's (`LinkItemUnreadable`), whatever was typed.
     */
    public func open(password: String?) async throws -> Opened {
        let fetched = try await load()
        let ctx = LinkContext(workspaceId: fetched.link.workspaceId, nodeId: fetched.node.id, keyEpoch: fetched.link.keyEpoch, linkId: fetched.link.id)
        let key = try linkOpen(
            ctx: ctx, envelope: try base64urlDecode(value: fetched.link.linkEnvelope), secret: try base64urlDecode(value: secret),
            password: password, salt: try base64urlDecode(value: fetched.link.linkSalt)
        )
        let root = try open(fetched.node, key: key)
        await typed.opened(with: password)
        return root
    }

    private func open(_ node: NodeView, key: Data) throws -> Opened {
        let metadata: NodeMetadata
        do {
            metadata = try metadataOpen(
                ctx: MetadataContext(workspaceId: node.workspaceId, nodeId: node.id, metadataVersion: node.metadataVersion),
                nodeKey: key, envelope: try base64urlDecode(value: node.metadataEnvelope)
            )
        } catch {
            throw LinkItemUnreadable()
        }
        nodeKeys[node.id] = key
        let root = Opened(node: node, metadata: metadata, nodeKey: key)
        opened[node.id] = root
        return root
    }

    private func open(_ node: NodeView) throws -> Opened {
        if let done = opened[node.id] { return done }
        // One workspace, the link's: a row naming another is not below the linked item.
        guard let link, node.workspaceId.lowercased() == link.link.workspaceId.lowercased(),
              let parentId = node.parentId, let parentKey = nodeKeys[parentId] else {
            throw DriveAPIError.server(500, "This item is outside the link.")
        }
        try node.checkEnvelopeSuite()
        let ctx = NodeKeyContext(workspaceId: node.workspaceId, nodeId: node.id, parentId: parentId, parentKeyEpoch: node.parentKeyEpoch, keyEpoch: node.keyEpoch)
        let key = try nodeOpen(ctx: ctx, parentKey: parentKey, keyEnvelope: try base64urlDecode(value: node.keyEnvelope))
        let metadata = try metadataOpen(
            ctx: MetadataContext(workspaceId: node.workspaceId, nodeId: node.id, metadataVersion: node.metadataVersion),
            nodeKey: key, envelope: try base64urlDecode(value: node.metadataEnvelope)
        )
        nodeKeys[node.id] = key
        let result = Opened(node: node, metadata: metadata, nodeKey: key)
        opened[node.id] = result
        return result
    }

    /* A folder's children, opened and sorted folders first; each by itself, as a folder of one's own lists them (Vault.openChain). */
    public func contents(of folderId: String) async throws -> FolderContents {
        var after: String? = nil
        var found = FolderContents()
        repeat {
            let page = try await api.linkChildren(token: token, nodeId: folderId, after: after)
            // The way down to it from the linked item, when the link was opened anew (`anew`).
            for row in page.ancestors + [page.folder] where nodeKeys[row.id] == nil { _ = try open(row) }
            for child in page.children {
                do { found.items.append(try open(child)) } catch where Damage.explains(error) { found.unreadable.append(UnreadableItem(child)) }
            }
            after = page.nextCursor
        } while after != nil
        found.items.sort(by: Opened.byName)
        found.unreadable.sort(by: UnreadableItem.inOrder)
        return found
    }

    private func openVersion(_ item: Opened) throws -> OpenedVersion {
        guard let nodeKey = nodeKeys[item.id] else { throw DriveAPIError.server(500, "Node not opened") }
        guard let current = item.node.currentVersion else { throw DriveAPIError.notFound("This file has no content yet.") }
        let opened = try Damage.ofRow {
            try HushOSCore.versionOpen(
                ctx: VersionContext(workspaceId: item.node.workspaceId, nodeId: item.id, versionId: current.id, objectId: current.objectId),
                suite: current.contentSuite, nodeKey: nodeKey, envelope: try base64urlDecode(value: current.contentKeyEnvelope),
                rowSize: current.plaintextSize.flatMap { UInt64($0) }
            )
        }
        let content = Content(
            workspaceId: item.node.workspaceId, objectId: current.objectId, suite: current.contentSuite, key: opened.key,
            nonce: try base64urlDecode(value: current.contentNonce), plaintextSize: opened.plaintextSize, thumbnailBytes: opened.thumbnailBytes
        )
        return OpenedVersion(content: content, versionId: current.id)
    }

    public func download(_ item: Opened, to destination: URL, gate: FamilyCopyGate? = nil, progress: @Sendable (Double) -> Void = { _ in }) async throws {
        // Taken before the address is awaited: a session that ends meanwhile writes nothing (TemporaryCopies.copyGate).
        let gate = gate ?? TemporaryCopies.copyGate(familyWorkspace: nil)
        let opened = try openVersion(item)
        let url = try await api.linkVersionURL(token: token, versionId: opened.versionId)
        guard var objectURL = URL(string: url.url) else { throw DriveAPIError.server(500, "Bad object URL") }
        // Resumable: a dropped chunk is fetched again, an expired address renewed, and a `.part`
        // an earlier try left is continued from its last whole chunk; it moves into place whole.
        let layout = try opened.layout
        try await Resumable.download(
            to: destination, count: layout.chunkCount, chunkBytes: layout.chunkBytes, size: opened.content.plaintextSize,
            onExpired: { if let fresh = URL(string: (try await api.linkVersionURL(token: token, versionId: opened.versionId)).url) { objectURL = fresh } },
            progress: progress, gate: gate
        ) { index in
            let ciphertext = try await api.range(objectURL, try opened.range(index))
            return try chunkDecrypt(content: opened.content, index: index, ciphertext: ciphertext)
        }
    }

    public func thumbnail(_ item: Opened) async throws -> Data? {
        guard item.hasThumbnail, let version = item.node.currentVersion else { return nil }
        let opened = try openVersion(item)
        guard opened.content.thumbnailBytes > 0 else { return nil }
        let urls = try await api.linkThumbnails(token: token, versionIds: [version.id])
        guard let entry = urls.urls.first, let url = URL(string: entry.url) else { return nil }
        let ciphertext = try await api.range(url, try thumbnailRange(suite: opened.content.suite, plaintextSize: opened.content.plaintextSize, thumbnailBytes: opened.content.thumbnailBytes))
        return try thumbnailDecrypt(content: opened.content, fetched: ciphertext)
    }

    /* Files a report on the linked item, sealing its key to every operator; anonymous. */
    public func report(_ item: Opened, category: String, reason: String, email: String?) async throws -> Bool {
        guard let nodeKey = nodeKeys[item.id] else { throw DriveAPIError.server(500, "Node not opened") }
        let body = try await Reports.body(api: api, item: item, nodeKey: nodeKey, category: category, reason: reason, email: email, via: ["link": token])
        return try await api.post("/reports", body: body, as: ReportFiled.self).duplicate
    }
}

extension DriveAPI {
    /* PATCH /links/:id: a new seal (a password set, changed or removed) and or a new end date; the URL stays. */
    public func updateLink(_ linkId: String, body: [String: Any]) async throws -> LinkView {
        try await performPublic(try mutationPublic("/links/\(linkId)", method: "PATCH", body: body), as: LinkResponse.self).link
    }
}

extension Vault {
    /*
     * Changes a link's password or end date, as the web's `updateLink` does. `password` nil leaves it,
     * `.some(nil)` removes it, `.some(text)` sets it; `expiresAt` the same way. The secret and token stay,
     * so whoever already has the link keeps the same address.
     */
    public func updateLink(_ link: LinkView, for item: Opened, password: String?? = nil, expiresAt: Date?? = nil) async throws -> LinkView {
        // In a family folder a change is a write there (its maker's or a manager's), under the key the ledger holds.
        if isFamilyWorkspace(item.node.workspaceId) {
            return try await writing {
                guard try await familyTarget(item.node.workspaceId) else { throw FamilyWriteError.notOpen }
                return try await changeLink(link, for: item, password: password, expiresAt: expiresAt)
            }
        }
        return try await inWriteTurn { try await changeLink(link, for: item, password: password, expiresAt: expiresAt) }
    }

    private func changeLink(_ link: LinkView, for item: Opened, password: String??, expiresAt: Date??) async throws -> LinkView {
        var body: [String: Any] = ["workspaceId": item.node.workspaceId, "keyEpoch": link.keyEpoch]
        if let password {
            guard let nodeKey = linkKey(of: item, at: link.keyEpoch), let sealed = link.secretEnvelope else {
                throw DriveAPIError.server(400, "This link can’t be changed. Turn it off and make a new one.")
            }
            try LinkKdf.check(link.kdfVersion)
            let ctx = LinkContext(workspaceId: item.node.workspaceId, nodeId: item.id, keyEpoch: link.keyEpoch, linkId: link.id)
            let resealed = try linkReseal(ctx: ctx, nodeKey: nodeKey, secretEnvelope: try base64urlDecode(value: sealed), password: password)
            body["seal"] = [
                "linkEnvelope": resealed.linkEnvelope, "linkSalt": resealed.linkSalt,
                "hasPassword": resealed.hasPassword, "secretEnvelope": resealed.secretEnvelope,
            ]
        }
        if let expiresAt { body["expiresAt"] = expiresAt.map { ISO8601DateFormatter().string(from: $0) } ?? NSNull() }
        return try await api.updateLink(link.id, body: body)
    }
}
