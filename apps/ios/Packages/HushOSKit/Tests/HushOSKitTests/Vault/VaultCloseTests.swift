import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * The end of a session closes its vault, whoever still holds it: no key and no name stays in it, and every question is refused
 * with an error, never answered as if nothing were there. What waits for the same person goes on in their next session.
 */
extension OnFakeDrive {
@Suite struct VaultCloseTests {
    /* The keys and names of `wanted` that can still be reached from `from`. */
    static func reached(_ from: Any, _ wanted: [String: Any]) -> Set<String> {
        var found: Set<String> = []
        var seen: Set<ObjectIdentifier> = []
        var open: [Any] = [from]
        while let at = open.popLast() {
            if let bytes = at as? Data {
                for (name, key) in wanted where key as? Data == bytes { found.insert(name) }
                continue
            }
            if let words = at as? String {
                for (name, word) in wanted { if let word = word as? String, words.contains(word) { found.insert(name) } }
                continue
            }
            let mirror = Swift.Mirror(reflecting: at)
            if mirror.displayStyle == .class || String(describing: type(of: at)) == "Vault" {
                guard seen.insert(ObjectIdentifier(at as AnyObject)).inserted else { continue }
            }
            open.append(contentsOf: mirror.children.map(\.value))
        }
        return found
    }

    private func etags(_ sealed: Vault.SealedUpload) -> [Int: String] {
        Dictionary(uniqueKeysWithValues: (1 ... sealed.partCount).map { ($0, "\"part\"") })
    }

    /*
     * Somebody holds the vault after its session ended. Fails if it answers from what it held or as if nothing were there, says
     * it as an answer of the server's, or keeps a key or a name.
     */
    @Test func aVaultHeldPastTheEndAnswersNothing() async throws {
        let server = try FakeDrive()
        let vault = try await RotationTests().readyVault(server)
        let root = try randomBytes(length: 32)
        await vault.adopt(accountKey: root)
        _ = try await vault.listChildren(of: server.root)
        let b = try #require(await vault.item(server.b))
        _ = try await vault.listChildren(of: server.a)
        let f = try #require(await vault.item(server.f))
        let wanted: [String: Any] = ["the account's key": root, "the drive's key": server.workspaceKey, "a folder's key": try #require(server.currentKey(server.b)),
                                     "a file's key": try #require(server.currentKey(server.f)), "a signing key": server.identity.signingSeed, "a name": f.name]
        #expect(Self.reached(vault, wanted) == Set(wanted.keys), "the walk sees what an open vault holds")

        let taken = try await vault.unlockAccount()
        vault.close()
        await vault.letGo()
        #expect(taken == root, "a seal still running on it goes on under the real key")
        #expect(Self.reached(vault, wanted) == [])

        let asked = Tally()
        server.intercept = { _, _, _ in asked.add(); return nil }
        let asks: [(String, @Sendable () async throws -> Void)] = [
            ("a folder", { _ = try await vault.listChildren(of: server.root) }), ("a file", { _ = try await vault.resolve(server.f) }),
            ("the drive", { _ = try await vault.loadWorkspace() }), ("the account's key", { _ = try await vault.unlockAccount() }),
            ("the trash", { _ = try await vault.trash() }), ("a sync", { _ = try await vault.sync() }),
            ("a version", { _ = try await vault.openVersion(f) }), ("a rename", { _ = try await vault.rename(f.ref, to: "later.txt") }),
            ("a new folder", { _ = try await vault.createFolder(in: b.id, name: "later") }),
        ]
        for (what, ask) in asks { await #expect(throws: SessionOver.self, "\(what)") { try await ask() } }
        #expect(asked.count == 0, "nothing is sent under it")
        #expect(await vault.item(server.f) == nil)
        #expect(await vault.catalogueRecents() == nil)
    }

    /* The ended session's request gets no answer. Fails if its caller waits for it, or takes it for an answer. */
    @Test func aHangingRequestEndsWithItsSession() async throws {
        let server = try FakeDrive()
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [NeverAnswers.self]
        let vault = Vault(api: DriveAPI(session: server.session, configuration: configuration), session: server.session, account: CopyEpoch())
        let asking = Task { try await vault.api.workspace() }
        let reading = Task { try await vault.api.range(URL(string: "https://store.example/object")!, ByteRange(start: 0, end: 9)) }
        while NeverAnswers.asked.count < 2 { try await Task.sleep(for: .milliseconds(10)) }
        vault.close()
        await #expect(throws: SessionOver.self) { _ = try await asking.value }
        await #expect(throws: SessionOver.self) { _ = try await reading.value }
    }

    /*
     * The end comes as the server is asked to begin a queued upload, or while its parts are sealed. Fails if what comes out is
     * anything but this file under its own key, or the next session can't upload it.
     */
    @Test(arguments: [true, false]) func aSealCutOffIsNothingOrTheFileItself(atTheBegin: Bool) async throws {
        let server = try FakeDrive()
        let vault = try await KeyChangeElsewhereTests().launched(server)
        let words = Data((0 ..< (atTheBegin ? 2_000 : 40 << 20)).map { UInt8(truncatingIfNeeded: $0 &* 31) })
        let content = try temporaryFile("content", words)
        let folder = content.deletingLastPathComponent()
        defer { try? FileManager.default.removeItem(at: folder) }
        if atTheBegin {
            server.intercept = { method, parts, _ in
                if method == "POST", parts.last == "uploads" { vault.close() }
                return nil
            }
        }
        let sealing = Task {
            try await vault.sealUpload(fileURL: content, name: "late.txt", mime: "text/plain", in: server.a, replacing: nil, thumbnail: nil, into: folder)
        }
        if !atTheBegin {
            while !FileManager.default.fileExists(atPath: folder.appendingPathComponent("part-1").path) { await Task.yield() }
            vault.close()
        }
        var sealed: Vault.SealedUpload?
        do { sealed = try await sealing.value } catch { #expect(error is SessionOver) }
        if atTheBegin { #expect(sealed == nil) }
        server.intercept = nil

        let next = try await KeyChangeElsewhereTests().launched(server)
        if sealed == nil {
            #expect(try Data(contentsOf: content) == words, "the file waits")
            QueuedFile.dropAttempt(in: folder) { true }
            sealed = try await next.sealUpload(fileURL: content, name: "late.txt", mime: "text/plain", in: server.a, replacing: nil, thumbnail: nil, into: folder)
        }
        let whole = try #require(sealed)
        let made = try await next.finishUpload(whole, etags: etags(whole))
        #expect(made.name == "late.txt")
        let version = try await next.openVersion(made)
        var read = Data()
        var stored = Data()
        for part in 1 ... whole.partCount { stored.append(try Data(contentsOf: folder.appendingPathComponent("part-\(part)"))) }
        for index in 0 ..< (try version.layout.chunkCount) {
            let range = try version.range(index)
            read.append(try chunkDecrypt(content: version.content, index: index, ciphertext: stored.subdata(in: Int(range.start) ..< Int(range.end) + 1)))
        }
        #expect(read.prefix(words.count) == words)
    }

    /*
     * The server finishes a queued upload as its session ends, and nobody hears. Fails if the close counts as an answer, or if
     * the file is sent a second time.
     */
    @Test func aLandingNobodyHeardIsThereOnce() async throws {
        let server = try FakeDrive()
        let vault = try await KeyChangeElsewhereTests().launched(server)
        let content = try temporaryFile("content", Data("marker".utf8))
        let folder = content.deletingLastPathComponent()
        defer { try? FileManager.default.removeItem(at: folder) }
        let sealed = try await vault.sealUpload(fileURL: content, name: "late.txt", mime: "text/plain", in: server.a, replacing: nil, thumbnail: nil, into: folder)
        server.beforeComplete = { vault.close() }
        await #expect(throws: SessionOver.self) { _ = try await vault.finishUpload(sealed, etags: etags(sealed)) }
        #expect(server.completed.count == 1)
        #expect(await vault.setback(of: SessionOver(), on: sealed, restarts: 0, asked: false, in: folder) == .left)

        let next = try await KeyChangeElsewhereTests().launched(server)
        var stopped: (any Error)?
        do { _ = try await next.finishUpload(sealed, etags: etags(sealed)) } catch { stopped = error }
        if let stopped, !(stopped is UploadLanded) {
            #expect(await next.setback(of: stopped, on: sealed, restarts: 0, asked: true, in: folder) == .landed)
        }
        #expect(server.begins.count == 1 && server.completed.count == 1)
    }

    /*
     * The server had refused the upload for good just as the session ended. Fails if the closed vault still judges it: the queue
     * would begin it again, give it up, or have it aborted under a session that is over.
     */
    @Test func aClosedVaultJudgesNoUpload() async throws {
        let server = try FakeDrive()
        let vault = try await KeyChangeElsewhereTests().launched(server)
        let content = try temporaryFile("content", Data("marker".utf8))
        let folder = content.deletingLastPathComponent()
        defer { try? FileManager.default.removeItem(at: folder) }
        let sealed = try await vault.sealUpload(fileURL: content, name: "late.txt", mime: "text/plain", in: server.a, replacing: nil, thumbnail: nil, into: folder)
        let expired = DriveAPIError.server(409, DriveAPIError.uploadExpired)
        #expect(UploadSetback.of(expired, expiresAt: nil, restarts: 0, asked: false, in: folder) == .startAgain)
        vault.close()
        #expect(await vault.setback(of: expired, on: sealed, restarts: 0, asked: false, in: folder) == .left)
        #expect(server.aborted.isEmpty)
    }

    /*
     * The same person signs in again: the text they hadn't saved and the file they kept are still theirs. Fails if the closed vault
     * says there is no draft (the editor would drop it), or clears up kept files by what it no longer holds.
     */
    @Test func whatWaitsOnThePhoneStays() async throws {
        let server = try FakeDrive()
        let phone = try KeptStoreTests.Phone(userId: server.session.userId, drive: server.workspace)
        try await Offline.$home.withValue(phone.home) {
            func opened() async throws -> Vault {
                let vault = try await KeyChangeElsewhereTests().launched(server)
                await vault.adopt(accountKey: phone.accountKey)
                return vault
            }
            let vault = try await opened()
            _ = try phone.key()
            try phone.keep(try phone.place(server.f), "version one")
            try await vault.startKept()
            #expect(Offline.entries().map(Offline.bytes) == [Data("version one".utf8)])
            let file = try #require(await vault.item(server.f))
            let store = DraftStore(folder: phone.home.appendingPathComponent("drafts"))
            let base = try #require(file.node.currentVersion?.id)
            let typed = Draft(frame: DraftFrame(baseVersionId: base, format: TextFormat(encoding: .utf8, lineEnding: .lf, mixed: false), savedAt: DraftStore.clock()),
                              text: "typed", selection: DraftSelection(from: 0, to: 0), sourceVersionId: base)
            #expect(await vault.writeDraft(typed, of: file, asked: nil, store: store))
            vault.close()
            await vault.letGo()
            guard case .unavailable = await vault.readDraft(of: file, store: store) else { Issue.record("the closed vault answered"); return }
            await vault.removeDraft(of: file, store: store)
            #expect(await vault.keptGone(file.ref, isFolder: false) == false)
            _ = await vault.refreshOffline([server.f])
            #expect(Offline.entries().map(Offline.bytes) == [Data("version one".utf8)])
            #expect(await try opened().readDraft(of: file, store: store).draft?.text == "typed")
        }
    }

    /* Fails if the end of one session reaches the next one's vault, or a closed vault is handed out again. */
    @Test func theNextVaultIsAnotherAndStaysOpen() async throws {
        let server = try FakeDrive()
        let current = Vault.Current()
        let first = current.vault(for: server.session)
        #expect(current.vault(for: server.session) === first)
        current.forget()
        #expect(first.isOver)
        let second = current.vault(for: server.session)
        #expect(second !== first && !second.isOver)
        first.close()
        #expect(!second.isOver)
        let again = SharedKeychain.Session(origin: server.session.origin, token: "again", userId: server.session.userId)
        let third = current.vault(for: again)
        #expect(second.isOver && !third.isOver, "the one it takes over from is closed")
    }
}
}

/* Never answers, and counts who asked. */
private final class NeverAnswers: URLProtocol {
    static let asked = Tally()
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() { Self.asked.add() }
    override func stopLoading() {}
}
