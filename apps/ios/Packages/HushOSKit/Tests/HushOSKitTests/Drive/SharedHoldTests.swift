import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/* When a folder or a file out of someone's share closes on this phone: against the vault's own request for the shares. */
@Suite(.serialized)
struct SharedHoldTests {
    let sam = UUID().uuidString.lowercased()
    let vault: Vault

    init() {
        let session = SharedKeychain.Session(origin: "https://drive.test", token: "token", userId: UUID().uuidString.lowercased())
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [SharesAnswer.self]
        vault = Vault(api: DriveAPI(session: session, configuration: configuration), session: session, account: CopyEpoch())
    }

    private func at(_ node: String) -> NodeRef { NodeRef(workspaceId: sam, nodeId: node) }

    /* Asked of the server only when it can change the answer. */
    private func never() async -> Bool {
        Issue.record("the server was asked about the item itself")
        return false
    }

    /* A folder of Sam's in this vault, under a key of its own: a vault holds no row its key doesn't open. */
    private func hold(_ id: String, under parent: String) async throws {
        let key = try randomBytes(length: 32)
        let ctx = NodeKeyContext(workspaceId: sam, nodeId: id, parentId: parent, parentKeyEpoch: 1, keyEpoch: 1)
        let metadata = NodeMetadata(name: "x", mime: nil, size: nil, modified: nil, attributes: [:])
        let sealed = try metadataSeal(ctx: MetadataContext(workspaceId: sam, nodeId: id, metadataVersion: 1), nodeKey: key, metadata: metadata)
        let row = NodeView(id: id, workspaceId: sam, parentId: parent, kind: "folder", keyEpoch: 1, parentKeyEpoch: 1,
                           keyEnvelope: base64urlEncode(bytes: try nodeWrap(ctx: ctx, parentKey: try randomBytes(length: 32), nodeKey: key)), metadataVersion: 1,
                           metadataEnvelope: base64urlEncode(bytes: sealed), currentVersion: nil, trashedAt: nil, changeSeq: 1, createdAt: nil, updatedAt: nil)
        _ = try await vault.adopt(row, nodeKey: key, metadata: metadata, in: sam)
    }

    /*
     * A failed request for the shares gives no list, so the last one stands: a lost connection and a server's refusal close
     * nothing, and only the answer without the share does. Fails if a failure is ever read as "nothing is shared".
     */
    @Test func onlyTheServersAnswerEndsIt() async throws {
        let (letters, old) = (UUID().uuidString.lowercased(), UUID().uuidString.lowercased())
        try await hold(old, under: letters)
        var listed = [at(letters)], held = SharedHold()
        #expect(await held.look(at: at(old), listed: listed, by: vault, gone: never) == .shared)
        #expect(held.share == at(letters))
        func ask() async {
            // As the app takes an answer: what was listed stays when none came.
            if let mounts = try? await vault.mountShares() { listed = mounts.map(\.place) }
        }
        for failure in [nil, 500, 503, 404] {
            SharesAnswer.status = failure
            await ask()
            #expect(await held.look(at: at(old), listed: listed, by: vault, gone: never) == .shared, "\(failure.map(String.init) ?? "no connection")")
        }
        SharesAnswer.status = 200
        await ask()
        #expect(await held.look(at: at(old), listed: listed, by: vault, gone: never) == .ended)
        // An editor was open over it: once that has closed, the folder is asked about again, and still closes.
        #expect(await held.look(at: at(old), listed: listed, by: vault, gone: never) == .ended)
    }

    /*
     * The folder above isn't held here for a moment (its owner's keys are changing), and another share of Sam's ends: this one
     * is still listed, and nothing closes. Fails if "no share holds it" is taken for the end of the share, or if the end of the
     * folder's own share closes it while another of Sam's may still hold it.
     */
    @Test func aGapInTheFoldersIsNoEnd() async throws {
        let (letters, old, cover, trips) = (UUID().uuidString.lowercased(), UUID().uuidString.lowercased(), UUID().uuidString.lowercased(), UUID().uuidString.lowercased())
        try await hold(old, under: letters)
        try await hold(cover, under: old)
        var held = SharedHold()
        #expect(await held.look(at: at(cover), listed: [at(trips), at(letters)], by: vault, gone: never) == .shared)
        await vault.forget(old)
        #expect(await held.look(at: at(cover), listed: [at(letters)], by: vault, gone: never) == .unsure)
        // Its own share is over. The one still listed may hold it higher up: only the server's word on the item itself decides.
        #expect(await held.look(at: at(cover), listed: [at(trips)], by: vault, gone: { false }) == .unsure)
        #expect(await held.look(at: at(cover), listed: [at(trips)], by: vault, gone: { true }) == .ended)
        // Never seen in a share: nothing of it to end.
        var other = SharedHold()
        #expect(await other.look(at: at(cover), listed: [], by: vault, gone: never) == .unsure)
    }
}

/* What is shared with this account: no connection (nil), a refusal, or nothing at all (200). */
private final class SharesAnswer: URLProtocol {
    nonisolated(unsafe) static var status: Int?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let status = Self.status else { client?.urlProtocol(self, didFailWithError: URLError(.networkConnectionLost)); return }
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(status == 200 ? #"{"shares":[]}"#.utf8 : #"{"message":"No"}"#.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
