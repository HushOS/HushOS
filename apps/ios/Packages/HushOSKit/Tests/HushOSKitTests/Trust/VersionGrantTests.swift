import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * A photo shared or linked without its location and camera details (docs/editing-design.md, "As
 * built: cleaned share copies") is held to the cleaned version on a route of its own, the version
 * in its path. A server from before has no such route: it answers 404 and grants nothing, and the
 * phone never tries the plain route, which that server would serve with whatever is current. And a
 * grant the server made counts as made even when noting it in the settings fails after: the sheet
 * is handed what was made, so a shared copy is never deleted again. Against a stub server whose
 * settings can't be read (the ledger note fails).
 */
@Suite(.serialized)
struct VersionGrantTests {
    let session = SharedKeychain.Session(origin: "https://drive.test", token: "token", userId: UUID().uuidString.lowercased())
    let workspace = UUID().uuidString.lowercased()
    let identity: IdentityKeys
    let grantee: IdentityKeys

    init() throws {
        func make(_ userId: String) throws -> IdentityKeys {
            let root = try randomBytes(length: 32)
            return try identityOpen(userId: userId, accountKey: root, envelope: try identityCreate(userId: userId, accountKey: root, keyVersion: 1))
        }
        identity = try make(session.userId)
        grantee = try make("sam")
    }

    /* The vault, the photo it holds the key of, and Sam as checked. */
    func setUp(_ server: GrantServer) async throws -> (Vault, Opened, CheckedGrantee) {
        GrantServer.current = server
        let vault = Vault(api: DriveAPI(session: session, configuration: GrantServer.configuration), session: session, account: CopyEpoch())
        // The account's own workspace, as the server answered for it: a write reads it first (`catchUpBeforeWriting`).
        await vault.adopt(workspace: WorkspaceView(workspaceId: workspace, changeSeq: nil, grant: nil, root: nil), key: try randomBytes(length: 32))
        await vault.adopt(identity: identity)
        let id = try newId(kind: .node, scopeId: workspace).id
        let node = NodeView(id: id, workspaceId: workspace, parentId: nil, kind: "file", keyEpoch: 4, parentKeyEpoch: 1, keyEnvelope: "",
                            metadataVersion: 1, metadataEnvelope: "", currentVersion: nil, trashedAt: nil, changeSeq: 1, createdAt: nil,
                            updatedAt: nil)
        let photo = try await vault.hold(node, nodeKey: try randomBytes(length: 32),
                                          metadata: NodeMetadata(name: "IMG.jpg", mime: "image/jpeg", size: nil, modified: nil, attributes: [:]),
                                          in: workspace)
        let contact = Contact(userId: "sam", name: "Sam", email: "sam@example.com", identityVersion: 2,
                              encryptionPublicKey: grantee.encryptionPublicKey, signingPublicKey: grantee.signingPublicKey,
                              mlDsaPublicKey: grantee.mlDsaPublicKey, kemPublicKey: grantee.kemPublicKey, keysSignature: nil, upgraded: false,
                              fingerprint: nil)
        let checked = CheckedGrantee(contact: contact, publicKey: try base64urlDecode(value: grantee.encryptionPublicKey),
                                     kem: try base64urlDecode(value: try #require(grantee.kemPublicKey)), trustChanged: false)
        return (vault, photo, checked)
    }

    @Test func aServerFromBeforeGrantsNothingAndThePlainRouteIsNeverTried() async throws {
        let server = GrantServer(versioned: false)
        let (vault, photo, sam) = try await setUp(server)
        await #expect(throws: (any Error).self) { _ = try await vault.share(photo, to: sam, role: "viewer", expectedVersionId: "v-clean") }
        await #expect(throws: (any Error).self) {
            _ = try await vault.createLink(for: photo, password: nil, expiresAt: nil, expectedVersionId: "v-clean")
        }
        #expect(server.paths == ["/api/drive/nodes/\(photo.id)/versions/v-clean/shares", "/api/drive/nodes/\(photo.id)/versions/v-clean/links"])
        #expect(server.granted.isEmpty)
    }

    /* Replace and delete's purge: held to the saved version, on its own route; a server from before has none. */
    @Test(arguments: [501, 404])
    func aHeldDeleteOnAServerFromBeforeDeletesNothingAndIsToldApart(_ status: Int) async throws {
        // A server from before answers a Drive route it doesn't define 501 `unsupported`; an older one, a bare 404.
        let server = GrantServer(versioned: false, unknown: status == 501 ? (501, ["code": "unsupported", "message": "This server does not offer that yet."])
                                                                          : (404, ["message": "NOT_FOUND"]))
        let (vault, photo, _) = try await setUp(server)
        #expect(await VersionHistory.vault(vault, file: photo).purge(beneath: "v-saved", versionChanges: 3, allowed: { true }) == .unsupported)
        #expect(server.paths == ["/api/drive/nodes/\(photo.id)/history/beneath/v-saved"])
        // The route's own "no such file" is not a server from before.
        let current = GrantServer(versioned: true)
        let (newer, _, _) = try await setUp(current)
        await #expect(throws: DriveAPIError.self) {
            try await newer.api.discardHistory(of: "n-gone", beneath: "v-saved", versionChanges: 3, versions: nil, workspaceId: workspace)
        }
    }

    @Test func aShareMadeWhoseNoteFailedIsHandedBackAsMade() async throws {
        let server = GrantServer(versioned: true)
        let (vault, photo, sam) = try await setUp(server)
        do {
            _ = try await vault.share(photo, to: sam, role: "viewer", expectedVersionId: "v-clean")
            Issue.record("the settings were noted")
        } catch let made as GrantUnrecorded<SharedWith> {
            #expect(made.granted.share.id == "share-1")
        }
        #expect(server.granted == ["share"])
    }

    /* Fails if a role that changed is said not to have, since its note failed. */
    @Test func aRoleChangedWhoseNoteFailedIsChanged() async throws {
        let server = GrantServer(versioned: true)
        let (vault, photo, sam) = try await setUp(server)
        #expect(try await vault.changeRole(of: sam, on: photo, to: "editor").left == "Shared, but HushOS couldn’t note it. Share it again or it may stop opening.")
        #expect(server.granted == ["share"])
    }

    @Test func aLinkMadeWhoseNoteFailedIsHandedBackWithItsAddress() async throws {
        let server = GrantServer(versioned: true)
        let (vault, photo, _) = try await setUp(server)
        do {
            _ = try await vault.createLink(for: photo, password: nil, expiresAt: nil, expectedVersionId: "v-clean")
            Issue.record("the settings were noted")
        } catch let made as GrantUnrecorded<MadeLink> {
            #expect(made.granted.link.id == server.linkIds.first)
            #expect(made.granted.url.absoluteString.hasPrefix("https://drive.test/s/"))
        }
        #expect(server.granted == ["link"])
    }
}

/* Drive's grant routes, as a server from before (no version routes) or one after; settings never answer. */
final class GrantServer: @unchecked Sendable {
    nonisolated(unsafe) static var current: GrantServer?
    static var configuration: URLSessionConfiguration {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [GrantServerProtocol.self]
        return configuration
    }

    let versioned: Bool
    /* What it answers a route it doesn't have. */
    let unknown: (Int, [String: Any])
    private let lock = NSLock()
    private(set) var paths: [String] = []
    private(set) var granted: [String] = []
    private(set) var linkIds: [String] = []

    init(versioned: Bool, unknown: (Int, [String: Any]) = (404, ["message": "NOT_FOUND"])) {
        self.versioned = versioned
        self.unknown = unknown
    }

    func answer(_ request: URLRequest, body: [String: Any]) -> (Int, Any) {
        lock.lock()
        defer { lock.unlock() }
        let path = request.url?.path ?? ""
        paths.append(path)
        let isVersion = path.contains("/versions/")
        // A server after held deletes answers its own "no such file" for one it doesn't have.
        if request.httpMethod == "DELETE", versioned, path.contains("/beneath/") {
            return (404, ["code": "not-found", "message": "This version no longer exists."])
        }
        guard request.httpMethod == "POST", versioned || !isVersion else { return unknown }
        if path.hasSuffix("/shares") {
            granted.append("share")
            return (200, ["share": [
                "id": "share-1", "nodeId": "n", "role": body["role"] ?? "viewer", "keyEpoch": 4, "createdAt": "2026-12-02T00:00:00.000Z",
                "grantee": ["id": "sam", "name": "Sam", "email": "sam@example.com"], "granteeIdentity": NSNull(), "suite": 4,
            ]])
        }
        if path.hasSuffix("/links") {
            granted.append("link")
            if let id = body["linkId"] as? String { linkIds.append(id) }
            return (200, ["link": [
                "id": body["linkId"] ?? "link-1", "nodeId": "n", "keyEpoch": 4, "hasPassword": false, "expiresAt": NSNull(), "useCount": 0,
                "createdAt": "2026-12-02T00:00:00.000Z", "secretEnvelope": body["secretEnvelope"] ?? NSNull(), "kdfVersion": 1,
            ]])
        }
        return unknown
    }
}

final class GrantServerProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        var data = request.httpBody ?? Data()
        if data.isEmpty, let stream = request.httpBodyStream {
            stream.open()
            var buffer = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let read = stream.read(&buffer, maxLength: buffer.count)
                if read <= 0 { break }
                data.append(buffer, count: read)
            }
            stream.close()
        }
        guard let server = GrantServer.current else {
            client?.urlProtocol(self, didFailWithError: URLError(.cannotConnectToHost))
            return
        }
        let body = (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
        let (status, reply) = server.answer(request, body: body)
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: (try? JSONSerialization.data(withJSONObject: reply)) ?? Data())
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
