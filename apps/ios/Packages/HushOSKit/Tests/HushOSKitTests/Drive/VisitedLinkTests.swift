import Foundation
import Testing
@testable import HushOSKit

/*
 * What the server sends a link's visitor (crates/hushos-core/fixtures/visited-links.json, which packages/drive's
 * server.visited-link.test.ts makes and holds to the server's answers), read as this app reads it: opened, walked and
 * downloaded. Of the linked item it says neither where it lies nor how its key is sealed there. Fails if this app needs
 * any of that to open a link.
 */
@Suite(.serialized) struct VisitedLinkTests {
    struct Read: Decodable, Equatable { let path: String; let text: String? }

    private static func links() throws -> [[String: Any]] {
        let data = try Data(contentsOf: Checkout.file("crates/hushos-core/fixtures/visited-links.json"))
        let json = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
        return try #require(json["links"] as? [[String: Any]])
    }

    private func walk(_ vault: LinkVault, _ item: Opened, at path: String) async throws -> [Read] {
        guard item.isFolder else {
            let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
            defer { try? FileManager.default.removeItem(at: file) }
            try await vault.download(item, to: file)
            return [Read(path: path, text: try String(contentsOf: file, encoding: .utf8))]
        }
        let inside = try await vault.contents(of: item.id)
        #expect(inside.unreadable.isEmpty)
        var found = [Read(path: path, text: nil)]
        for child in inside.items { found += try await walk(vault, child, at: "\(path)/\(child.name)") }
        return found
    }

    @Test func everyKindOfLinkOpens() async throws {
        let links = try Self.links()
        #expect(links.count == 5)
        for link in links {
            VisitedServer.serve(answers: try #require(link["answers"] as? [String: Any]), objects: try #require(link["objects"] as? [String: String]))
            let configuration = URLSessionConfiguration.ephemeral
            configuration.protocolClasses = [VisitedServer.self]
            let vault = try LinkVault(api: PublicAPI(origin: "https://drive.test", configuration: configuration), url: try #require(link["url"] as? String))
            let password = link["password"] as? String
            #expect(try await vault.needsPassword() == (password != nil))
            let top = try await vault.open(password: password)
            let reads = try JSONDecoder().decode([Read].self, from: JSONSerialization.data(withJSONObject: try #require(link["reads"])))
            let found = try await walk(vault, top, at: top.name).sorted { $0.path < $1.path }
            #expect(found == reads, "\(link["what"] ?? "")")
        }
    }

    /*
     * Somebody goes back to a folder inside a link with a password, in which a file was saved again meanwhile. Fails if the
     * password is asked for again, if the folder doesn't open from the link alone, or if the file is listed as it was.
     */
    @Test func aLinkOpenedAnewShowsAFolderInItAsItIsNow() async throws {
        let link = try #require(try Self.links().first { $0["password"] is String })
        var answers = try #require(link["answers"] as? [String: Any])
        let objects = try #require(link["objects"] as? [String: String])
        VisitedServer.serve(answers: answers, objects: objects)
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [VisitedServer.self]
        let vault = try LinkVault(api: PublicAPI(origin: "https://drive.test", configuration: configuration), url: try #require(link["url"] as? String))
        #expect(try await vault.anew().root == nil)
        let top = try await vault.open(password: link["password"] as? String)
        let inner = try #require(try await vault.contents(of: top.id).items.first { $0.isFolder })
        let before = try #require(try await vault.contents(of: inner.id).items.first)

        let path = "/links/nodes/\(inner.id)/children", newer = UUID().uuidString.lowercased()
        var listing = try #require(answers[path] as? [String: Any]), children = try #require(listing["children"] as? [[String: Any]])
        let at = try #require(children.firstIndex { $0["id"] as? String == before.id })
        var version = try #require(children[at]["currentVersion"] as? [String: Any])
        version["id"] = newer
        children[at]["currentVersion"] = version
        listing["children"] = children
        answers[path] = listing
        VisitedServer.serve(answers: answers, objects: objects)

        let (again, root) = try await vault.anew()
        #expect(root?.id == top.id)
        let after = try await again.contents(of: inner.id)
        #expect(after.unreadable.isEmpty)
        #expect(after.items.first { $0.id == before.id }?.node.currentVersion?.id == newer)
        #expect(await again.item(inner.id)?.name == inner.name)
    }

    /*
     * The link is sealed again while somebody looks at it: under the same password (its item's key changed), then under another.
     * Fails if the same one is asked for again, if the other one isn't, if it is asked for on each page somebody goes back to, or if
     * the first one no longer opens the link once its maker takes it back.
     */
    @Test func aLinkSealedAgainOpensWithTheSamePasswordOnly() async throws {
        let link = try #require(try Self.links().first { $0["password"] is String })
        let password = try #require(link["password"] as? String), parts = try linkParse(url: try #require(link["url"] as? String))
        var answers = try #require(link["answers"] as? [String: Any]), open = try #require(answers["/links/open"] as? [String: Any])
        var row = try #require(open["link"] as? [String: Any])
        let node = try #require(open["node"] as? [String: Any])
        let ctx = LinkContext(workspaceId: try #require(row["workspaceId"] as? String), nodeId: try #require(node["id"] as? String),
                              keyEpoch: try #require((row["keyEpoch"] as? NSNumber)?.uint64Value), linkId: try #require(row["id"] as? String))
        let key = try linkOpen(ctx: ctx, envelope: try base64urlDecode(value: try #require(row["linkEnvelope"] as? String)), secret: try base64urlDecode(value: parts.secret),
                               password: password, salt: try base64urlDecode(value: try #require(row["linkSalt"] as? String)))
        func serve(_ envelope: String, _ salt: String) {
            (row["linkEnvelope"], row["linkSalt"]) = (envelope, salt)
            open["link"] = row
            answers["/links/open"] = open
            VisitedServer.serve(answers: answers, objects: [:])
        }
        // A link of the test's own to the same item: only its maker's side can be sealed again.
        let made = try linkCreate(ctx: ctx, nodeKey: key, password: password)
        serve(made.linkEnvelope, made.linkSalt)
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [VisitedServer.self]
        let vault = try LinkVault(api: PublicAPI(origin: "https://drive.test", configuration: configuration), url: "https://drive.test/s/\(made.token)#\(made.secret)")
        let top = try await vault.open(password: password)

        let sealed = try base64urlDecode(value: made.secretEnvelope)
        let same = try linkReseal(ctx: ctx, nodeKey: key, secretEnvelope: sealed, password: password)
        serve(same.linkEnvelope, same.linkSalt)
        let (again, root) = try await vault.anew()
        #expect(root?.id == top.id)
        let other = try linkReseal(ctx: ctx, nodeKey: key, secretEnvelope: sealed, password: password + "!")
        serve(other.linkEnvelope, other.linkSalt)
        let asked = try await again.anew()
        #expect(asked.root == nil)
        serve(same.linkEnvelope, same.linkSalt)
        #expect(try await asked.vault.anew().root?.id == top.id)
        serve(other.linkEnvelope, other.linkSalt)
        _ = try await asked.vault.open(password: password + "!")
        #expect(try await vault.anew().root?.id == top.id)
    }

    /* Somebody types a link's password and goes back before it opened. Fails if the page before then opens with it, unasked. */
    @Test func aPasswordTypedOnAPageThatWasLeftIsNotKept() async throws {
        let link = try #require(try Self.links().first { $0["password"] is String })
        let password = try #require(link["password"] as? String)
        VisitedServer.serve(answers: try #require(link["answers"] as? [String: Any]), objects: [:])
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [VisitedServer.self]
        let before = try LinkVault(api: PublicAPI(origin: "https://drive.test", configuration: configuration), url: try #require(link["url"] as? String))
        let left = try await before.anew().vault
        _ = try await Task {
            withUnsafeCurrentTask { $0?.cancel() }
            return try await left.open(password: password)
        }.value
        #expect(try await before.anew().root == nil)
        _ = try await left.open(password: password)
        #expect(try await before.anew().root != nil)
    }
}

/* Answers a link's routes with the fixture's answers, and the store's addresses with its bytes. */
private final class VisitedServer: URLProtocol {
    nonisolated(unsafe) private static var answers: [String: Any] = [:]
    nonisolated(unsafe) private static var objects: [String: String] = [:]
    private static let lock = NSLock()

    static func serve(answers: [String: Any], objects: [String: String]) {
        lock.withLock { (self.answers, self.objects) = (answers, objects) }
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    private func answer() -> (Int, Data) {
        guard let url = request.url else { return (400, Data()) }
        let (answers, objects) = Self.lock.withLock { (Self.answers, Self.objects) }
        if let object = objects[url.absoluteString], let bytes = try? base64urlDecode(value: object) {
            let range = (request.value(forHTTPHeaderField: "Range") ?? "").dropFirst("bytes=".count).split(separator: "-").compactMap { Int($0) }
            guard range.count == 2 else { return (400, Data()) }
            return (206, bytes.subdata(in: range[0] ..< min(range[1] + 1, bytes.count)))
        }
        guard let found = answers[String(url.path.dropFirst("/api/drive".count))], let body = try? JSONSerialization.data(withJSONObject: found) else { return (404, Data("{}".utf8)) }
        return (200, body)
    }

    override func startLoading() {
        let (status, body) = answer()
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: body)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
