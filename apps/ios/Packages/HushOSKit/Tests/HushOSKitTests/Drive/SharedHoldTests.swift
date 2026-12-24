import Foundation
import HushOSCore
import os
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

    /*
     * Opened from a link before the shares were listed, or once its share had just ended: still known to be out of a share, so
     * its end closes it. Fails if it is held by nothing, or if a folder of this account's own with the id of a shared one is
     * taken for that one.
     */
    @Test func whateverWayItIsOpenedItsShareIsNoted() async throws {
        let (letters, old, trips) = (UUID().uuidString.lowercased(), UUID().uuidString.lowercased(), UUID().uuidString.lowercased())
        try await hold(letters, under: UUID().uuidString.lowercased())
        try await hold(old, under: letters)
        #expect(await vault.openedThrough(at(old), listed: [at(trips), at(letters)]) == at(letters))
        let through = await vault.openedThrough(at(old), listed: [])
        #expect(through == at(letters))
        var held = SharedHold(through: through)
        #expect(await held.look(at: at(old), listed: [at(trips)], by: vault, gone: { true }) == .ended)
        #expect(await held.look(at: at(old), listed: [], by: vault, gone: never) == .ended)
        let mine = NodeRef(workspaceId: UUID().uuidString.lowercased(), nodeId: old)
        #expect(await vault.openedThrough(mine, listed: [at(letters), at(old)]) == mine)
    }

    /*
     * Two asks for the shares overlap, and the first is answered last, as the server had it before the share ended. Fails if
     * the vault takes that in: its row, its key and what this person may do there would stand over the newer answer's.
     */
    @Test func theVaultTakesNoListInThatALaterOneOvertook() async throws {
        let shared = try sharesAnswer()
        SharesAnswer.status = 200
        SharesAnswer.hold(true)
        defer { SharesAnswer.hold(false) }
        let first = Task { try await vault.listShares() }
        let asked = try await SharesAnswer.request(1)
        let second = Task { try await vault.listShares() }
        try await SharesAnswer.request(2).answer(Data(#"{"people":[],"shares":[]}"#.utf8))
        let newer = try await second.value
        asked.answer(shared)
        let late = try await first.value
        #expect(late.number == newer.number && late.mounts.isEmpty)
        #expect(await vault.shareRoles.isEmpty)
    }

    /*
     * A list is on its way into the vault, and what it asks there never comes. Fails if the next one, asked for later, waits for
     * it: Shared would stand still. Or if the first, once it goes on, leaves what it says here.
     */
    @Test func aListStuckOnItsWayInHoldsNoLaterOneUp() async throws {
        SharesAnswer.status = 200
        SharesAnswer.hold(true)
        defer { SharesAnswer.hold(false) }
        let first = Task { try await vault.listShares() }
        try await SharesAnswer.request(1).answer(try sharesAnswer())
        // The first asks for something of this account's own.
        let own = try await SharesAnswer.request(2)
        let newer = OSAllocatedUnfairLock<ShareList?>(initialState: nil)
        let second = Task { let list = try await vault.listShares(); newer.withLock { $0 = list } }
        try await SharesAnswer.request(3).answer(Data(#"{"people":[],"shares":[]}"#.utf8))
        for _ in 0 ..< 400 where newer.withLock({ $0 }) == nil { try await Task.sleep(for: .milliseconds(5)) }
        #expect(newer.withLock { $0 }?.mounts.isEmpty == true)
        own.answer(Data())
        #expect(try await first.value.mounts.isEmpty)
        try await second.value
        #expect(await vault.shareRoles.isEmpty)
    }

    /* A folder of Sam's as the server says it is shared. */
    private func sharesAnswer() throws -> Data {
        let id = UUID().uuidString.lowercased()
        let node = NodeView(id: id, workspaceId: sam, parentId: nil, kind: "folder", keyEpoch: 1, parentKeyEpoch: 1, keyEnvelope: "", metadataVersion: 1,
                            metadataEnvelope: "", currentVersion: nil, trashedAt: nil, changeSeq: 1, createdAt: nil, updatedAt: nil)
        let share: [String: Any] = ["id": "share", "workspaceId": sam, "role": "editor", "keyEpoch": 1, "shareEnvelope": "", "createdAt": "", "granterId": "sam",
                                    "node": try JSONSerialization.jsonObject(with: JSONEncoder().encode(node))]
        return try JSONSerialization.data(withJSONObject: ["people": [["id": "sam", "name": "Sam", "email": "sam@example.com", "encryptionPublicKey": ""]], "shares": [share]])
    }
}

/* What is shared with this account: no connection (nil), a refusal, or nothing at all (200). */
private final class SharesAnswer: URLProtocol {
    /* Written by the test and read on the loading thread. `held`: the requests waiting for the test to answer them, while it holds them. */
    private struct State: @unchecked Sendable { var status: Int?; var held: [SharesAnswer]? }
    private static let state = OSAllocatedUnfairLock(initialState: State())
    static var status: Int? {
        get { state.withLock { $0.status } }
        set { state.withLock { $0.status = newValue } }
    }

    static func hold(_ holds: Bool) { state.withLock { $0.held = holds ? [] : nil } }
    /* The request that came `number`th, once it has: a test that waits in vain fails, and ends. */
    static func request(_ number: Int) async throws -> SharesAnswer {
        for _ in 0 ..< 4000 {
            if let held = state.withLockUnchecked({ $0.held }), held.count >= number { return held[number - 1] }
            try await Task.sleep(for: .milliseconds(5))
        }
        throw URLError(.timedOut)
    }

    private var thread = Thread.current
    private var body = Data()

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let status = Self.status else { client?.urlProtocol(self, didFailWithError: URLError(.networkConnectionLost)); return }
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        (thread, body) = (Thread.current, Data(status == 200 ? #"{"people":[],"shares":[]}"#.utf8 : #"{"message":"No"}"#.utf8))
        let waits = Self.state.withLockUnchecked { state in
            state.held?.append(self)
            return state.held != nil
        }
        if !waits { finish() }
    }

    /* From the test: finished on the loading thread, as the system's own loads are. */
    func answer(_ data: Data) { perform(#selector(finish(_:)), on: thread, with: data, waitUntilDone: false, modes: [RunLoop.Mode.common.rawValue]) }

    @objc private func finish(_ data: Data) {
        body = data
        finish()
    }

    private func finish() {
        client?.urlProtocol(self, didLoad: body)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
