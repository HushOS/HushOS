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

    /* A file in a linked folder is saved again while the folder is open. Fails if the next look at the folder still has the earlier version. */
    @Test func aFileSavedAgainIsListedWithItsNewVersion() async throws {
        let link = try #require(try Self.links().first { link in
            (link["answers"] as? [String: Any])?.values.contains { Self.file(in: $0) != nil } == true && link["password"] as? String == nil
        })
        var answers = try #require(link["answers"] as? [String: Any])
        let objects = try #require(link["objects"] as? [String: String])
        VisitedServer.serve(answers: answers, objects: objects)
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [VisitedServer.self]
        let vault = try LinkVault(api: PublicAPI(origin: "https://drive.test", configuration: configuration), url: try #require(link["url"] as? String))
        let top = try await vault.open(password: nil)
        let before = try #require(try await vault.contents(of: top.id).items.first { !$0.isFolder })

        let newer = UUID().uuidString.lowercased()
        for (path, answer) in answers {
            guard var listing = answer as? [String: Any], var children = listing["children"] as? [[String: Any]],
                  let at = children.firstIndex(where: { $0["id"] as? String == before.id }), var version = children[at]["currentVersion"] as? [String: Any] else { continue }
            version["id"] = newer
            children[at]["currentVersion"] = version
            listing["children"] = children
            answers[path] = listing
        }
        VisitedServer.serve(answers: answers, objects: objects)
        let after = try #require(try await vault.contents(of: top.id).items.first { $0.id == before.id })
        #expect(before.node.currentVersion?.id != newer && after.node.currentVersion?.id == newer)
    }

    private static func file(in answer: Any) -> [String: Any]? {
        ((answer as? [String: Any])?["children"] as? [[String: Any]])?.first { $0["currentVersion"] is [String: Any] }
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
