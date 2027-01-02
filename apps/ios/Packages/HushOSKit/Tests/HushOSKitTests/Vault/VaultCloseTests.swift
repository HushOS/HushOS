import Foundation
import HushOSCore
import Synchronization
import Testing
@testable import HushOSKit

/*
 * The end of a session closes its vault, whoever still holds it: no key and no name stays in it, and every question is refused
 * with an error, never answered as if nothing were there. What waits for the same person goes on in their next session.
 */
/* Keys and names, by what they are; written once, before anybody looks. */
private struct Wanted: @unchecked Sendable { let all: [String: Any] }

extension Vault {
    /* The keys and names of `wanted` it still holds, looked at in its own turn: what it lets go of is written over meanwhile. */
    fileprivate func reached(_ wanted: Wanted) -> Set<String> { OnFakeDrive.VaultCloseTests.reached(self, wanted.all) }

    /* What `ask` finds in the very turn the vault closes in: refused already, and nothing let go of yet. */
    fileprivate func asItCloses<T: Sendable>(_ ask: @Sendable (isolated Vault) async throws -> T) async rethrows -> T {
        close()
        return try await ask(self)
    }
}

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

    /* What the end does by itself, soon after: nothing of `wanted` stays. */
    static func empties(_ vault: Vault, _ wanted: [String: Any], at line: SourceLocation = #_sourceLocation) async throws {
        let wanted = Wanted(all: wanted)
        for _ in 0 ..< 500 {
            if await vault.reached(wanted).isEmpty { return }
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(await vault.reached(wanted) == [], sourceLocation: line)
    }

    /* `there` in a few seconds, or the test ends here. */
    static func come(_ there: () -> Bool, at line: SourceLocation = #_sourceLocation) async throws {
        for _ in 0 ..< 1_000 where !there() { try await Task.sleep(for: .milliseconds(10)) }
        try #require(there(), "nothing was asked", sourceLocation: line)
    }

    /* `body` over in a few seconds, whatever the server does. */
    static func soon<T: Sendable>(_ body: @escaping @Sendable () async throws -> T, at line: SourceLocation = #_sourceLocation) async throws -> Result<T, any Error> {
        let ended = Tally()
        let work = Task { () -> Result<T, any Error> in
            defer { ended.add() }
            do { return .success(try await body()) } catch { return .failure(error) }
        }
        for _ in 0 ..< 1_000 where ended.count == 0 { try await Task.sleep(for: .milliseconds(10)) }
        if ended.count == 0 { Issue.record("still waiting for the server", sourceLocation: line); work.cancel() }
        return await work.value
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
        #expect(await vault.reached(Wanted(all: wanted)) == Set(wanted.keys), "the walk sees what an open vault holds")

        let taken = try await vault.unlockAccount()
        vault.close()
        try await Self.empties(vault, wanted)
        #expect(taken == root, "a seal still running on it goes on under the real key")
        await vault.adopt(accountKey: root)
        await vault.adopt(identity: server.identity)
        #expect(await vault.reached(Wanted(all: wanted)) == [], "what comes in late is kept by nobody")

        let asked = Tally()
        server.intercept = { _, _, _ in asked.add(); return nil }
        let asks: [(String, @Sendable () async throws -> Void)] = [
            ("a folder", { _ = try await vault.listChildren(of: server.root) }), ("a file", { _ = try await vault.resolve(server.f) }),
            ("the drive", { _ = try await vault.loadWorkspace() }), ("the account's key", { _ = try await vault.unlockAccount() }),
            ("the trash", { _ = try await vault.trash() }), ("a sync", { _ = try await vault.sync() }),
            ("a version", { _ = try await vault.openVersion(f) }), ("a rename", { _ = try await vault.rename(f.ref, to: "later.txt") }),
            ("a new folder", { _ = try await vault.createFolder(in: b.id, name: "later") }),
            ("the key to sign with", { _ = try await vault.signingIdentity() }), ("the marks' key", { _ = try await vault.marksKey(kept: nil, create: true) }),
        ]
        for (what, ask) in asks { await #expect(throws: SessionOver.self, "\(what)") { try await ask() } }
        #expect(asked.count == 0, "nothing is sent under it")
        await #expect(throws: SessionOver.self, "a row asked for as there or not") { _ = try await vault.heldItem(server.f) }
        #expect(await vault.item(server.f) == nil)
        #expect(await vault.catalogueRecents() == nil)
    }

    /*
     * Asked in the moment between the end and what the vault lets go of. Fails if a row or a key it still holds is handed out: the
     * Files app would go on listing the last person's drive.
     */
    @Test func nothingIsHandedOutAsItCloses() async throws {
        let server = try FakeDrive()
        let vault = try await KeyChangeElsewhereTests().launched(server)
        let f = try #require(await vault.item(server.f))
        await vault.markCatalogueReady()
        #expect(await vault.catalogueStanding(of: f.ref) != nil, "an open vault says where a file is")
        #expect(await vault.holdsTrashList, "and what is in the trash")
        let answered = try await vault.asItCloses { vault -> [String] in
            #expect(vault.opened[f.ref] != nil, "nothing is let go of yet")
            // The first two before any list, which would withdraw the catalogue.
            let given: [(String, Bool)] = [
                ("where a row is", vault.catalogueStanding(of: f.ref) != nil), ("the trash", vault.holdsTrashList),
                ("a row", vault.item(f.ref) != nil), ("a row by its id", vault.item(f.id) != nil), ("a drawn row", vault.openedItem(f.id) != nil),
                ("a key", vault.nodeKey(of: f) != nil), ("a key by its id", vault.nodeKey(f.id) != nil),
                ("a listed folder", vault.catalogueChildren(of: server.a) != nil), ("Recent", vault.catalogueRecents() != nil),
            ]
            var answered = given.filter(\.1).map(\.0)
            do { _ = try await vault.resolve(f.id); answered.append("a file") } catch is SessionOver {}
            do { _ = try vault.openVersion(f); answered.append("a version") } catch is SessionOver {}
            do { _ = try await vault.identityKeys(); answered.append("the identity") } catch is SessionOver {}
            do { _ = try await vault.contents(of: server.a); answered.append("a folder") } catch is SessionOver {}
            #expect(vault.opened[f.ref] != nil, "all of it was asked before anything was let go of")
            return answered
        }
        #expect(answered == [])
    }

    /*
     * A vault that did everything once: a family checked and indexed, the own drive, settings, what others share, a file added
     * from a link that never got its answer. Fails if a key, a name or a person of any of it stays, or comes back with an answer
     * that lands after the end.
     */
    @Test func nothingOfWhatItEverDidStays() async throws {
        let index = FamilyIndexTests(), taking = TakenInOnceTests()
        let family = try FamilyFixture()
        let server = try index.server(family)
        let inbox = try taking.folder("zebra Inbox", family)
        server.put(inbox, try index.ownFile(family, name: "zebra Lease.pdf", at: "2026-11-01T10:00:00.000Z"), family.photo)
        let phone = try await index.indexed(family, server)
        defer { phone.done() }
        let vault = phone.vault
        let shared = UUID().uuidString.lowercased(), drive = UUID().uuidString.lowercased()
        let row = try FamilyFixture.node(id: shared, in: drive, parent: UUID().uuidString.lowercased(), parentKey: try randomBytes(length: 32),
                                         key: try randomBytes(length: 32), kind: .folder, name: "zebra Shared", writer: family.creator)
        let share: [String: Any] = ["id": UUID().uuidString, "workspaceId": drive, "role": "viewer", "keyEpoch": 1, "shareEnvelope": "", "createdAt": "2026-11-01T10:00:00.000Z",
                                    "granter": ["id": family.creator.userId, "name": "zebra Ana", "email": "zebra@example.org", "encryptionPublicKey": ""],
                                    "node": try JSONSerialization.jsonObject(with: JSONEncoder().encode(row))]
        let late = Tally()
        server.keptRoute = { _, rest, _, _ in
            if rest == ["shares", "received"] { return noSuchList }
            if rest == ["shares"] { return (200, ["shares": [share]]) }
            guard rest == ["add-links", "waiting", "take-in"] else { return nil }
            if late.count > 0 { vault.close() }
            return (500, ["message": "The answer was lost"])
        }
        _ = try? await vault.mountShares()
        try await vault.readSettings()
        func take(_ name: String) async throws {
            let file = try taking.sent(in: family.personal)
            await vault.proved(file)
            await #expect(throws: (any Error).self) { _ = try await vault.takeIn([(file, name)], into: inbox, audience: []) {} }
        }
        try await take("zebra Taxes.pdf")
        let wanted: [String: Any] = [
            "the account's key": family.member.root, "the drive's key": family.personalKey, "its folder's key": family.personalRootKey,
            "a signing key": family.member.keys.signingSeed, "the family folder's key": family.rootKey, "a family file's key": family.photoKey,
            "a name": "zebra", "a shared folder": shared, "a family file": try #require(await vault.item(family.photo.ref)).name,
        ]
        #expect(await vault.reached(Wanted(all: wanted)) == Set(wanted.keys), "it holds all of it before")
        #expect(await vault.asksHeld == 2, "the ask, and that its sender was proven")

        let held = await vault.whatItFiled()
        late.add()
        try await take("zebra Later.pdf")
        try await Self.empties(vault, wanted)
        #expect(await vault.asksHeld == 0, "the ask that was cut off isn't kept either")
        #expect(await !vault.holdsShares)
        await vault.file(held)
        #expect(await vault.reached(Wanted(all: wanted)) == [], "an answer that files it after that leaves nothing")
        #expect(await vault.asksHeld == 0)
        #expect(await !vault.holdsShares)
    }

    /*
     * The answer is in as the session ends. Fails if it counts: a list would be shown to the next person, and an upload's part taken
     * for sent by a session that is over.
     */
    @Test func anAnswerThatIsInAsItEndsIsNobodys() async throws {
        let server = try FakeDrive()
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [AnswersAtOnce.self]
        let store = URL(string: "https://store.example/part")!
        for asks in 0 ..< 3 {
            let api = DriveAPI(session: server.session, configuration: configuration)
            AnswersAtOnce.answered.withLock { $0 = false }
            await #expect(throws: SessionOver.self, "\(asks)") {
                try await withTaskExecutorPreference(EndsBeforeItGoesOn { _ = api.calls.end() }) {
                    switch asks {
                    case 0: _ = try await api.workspace()
                    case 1: _ = try await api.range(store, ByteRange(start: 0, end: 1))
                    default: _ = try await api.putPart(store, data: Data("ab".utf8))
                    }
                }
            }
            #expect(api.calls.over)
        }
    }

    /*
     * A part of an upload is on its way as the session ends. Fails if its caller waits for the store, sends it again, or goes
     * round pausing for a session that never comes back.
     */
    @Test func aPartOnItsWayEndsWithItsSession() async throws {
        let server = try FakeDrive()
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [NeverAnswers.self]
        let api = DriveAPI(session: server.session, configuration: configuration)
        let store = URL(string: "https://part.example/\(UUID().uuidString)")!
        let (slept, tried) = (Tally(), Tally())
        async let sent = Self.soon { try await Resumable.run(online: { true }, sleep: { _ in slept.add() }) { tried.add(); return try await api.putPart(store, data: Data("ab".utf8)) } }
        try await Self.come { NeverAnswers.addresses.withLock { $0.contains(store) } }
        _ = api.calls.end()
        let came = try await sent
        #expect(throws: SessionOver.self) { try came.get() }
        #expect(tried.count == 1 && slept.count == 0)
        await #expect(throws: SessionOver.self) { _ = try await api.putPart(store, data: Data("ab".utf8)) }
    }

    /*
     * Another process hears that the session is over, which tells nothing in this one. Fails if a part still goes to the store,
     * whose address was given before that.
     */
    @Test func noPartGoesOutOnceAnotherProcessHeardTheEnd() async throws {
        let server = try FakeDrive()
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [NeverAnswers.self]
        let api = DriveAPI(session: server.session, configuration: configuration)
        let store = URL(string: "https://part.example/\(UUID().uuidString)")!
        let home = FileManager.default.temporaryDirectory.appendingPathComponent("verdicts-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: home) }
        try await SessionVerdicts.$home.withValue(home) {
            SessionVerdicts.heard(401, server.session)
            let sent = try await Self.soon { try await api.putPart(store, data: Data("ab".utf8)) }
            #expect(throws: DriveAPIError.self) { _ = try sent.get() }
        }
        #expect(!NeverAnswers.addresses.withLock { $0.contains(store) })
    }

    /* The ended session's request gets no answer. Fails if its caller waits for it, or takes it for an answer. */
    @Test func aHangingRequestEndsWithItsSession() async throws {
        let server = try FakeDrive()
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [NeverAnswers.self]
        let vault = Vault(api: DriveAPI(session: server.session, configuration: configuration), session: server.session, account: CopyEpoch())
        let store = URL(string: "https://store.example/\(UUID().uuidString)")!
        async let asking = Self.soon { try await vault.api.workspace() }
        async let reading = Self.soon { try await vault.api.range(store, ByteRange(start: 0, end: 9)) }
        try await Self.come { NeverAnswers.addresses.withLock { asked in asked.contains(store) && asked.contains { $0.path.hasSuffix("/workspace") } } }
        vault.close()
        let (asked, read) = try await (asking, reading)
        #expect(throws: SessionOver.self) { _ = try asked.get() }
        #expect(throws: SessionOver.self) { _ = try read.get() }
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
     * A large upload past its first day, given more time as its addresses were asked for again, and then cancelled from elsewhere.
     * Fails if the phone keeps only the first end: it would take the upload for expired, and send the file again.
     */
    @Test func moreTimeIsKeptWithTheAddresses() async throws {
        let server = try FakeDrive()
        let vault = try await KeyChangeElsewhereTests().launched(server)
        let content = try temporaryFile("content", Data("marker".utf8))
        let folder = content.deletingLastPathComponent()
        defer { try? FileManager.default.removeItem(at: folder) }
        var sealed = try await vault.sealUpload(fileURL: content, name: "film.mov", mime: nil, in: server.a, replacing: nil, thumbnail: nil, into: folder)
        let first = Date(timeIntervalSince1970: 2_000_000_000), day: TimeInterval = 24 * 3600
        sealed.expiresAt = first
        var end: String? = (first + day).ISO8601Format()
        server.intercept = { method, parts, _ in
            guard method == "GET", parts.last == "parts" else { return nil }
            var answer: [String: Any] = ["parts": [["partNumber": 1, "length": 0, "url": "https://drive.test/store/fresh"] as [String: Any]],
                                         "urlExpiresAt": "2099-01-01T00:00:00Z"]
            answer["uploadExpiresAt"] = end
            return (200, answer)
        }
        let fresh = try await vault.readdressed(sealed, parts: [1])
        #expect(fresh.urls[1] == "https://drive.test/store/fresh")
        let cancelled = DriveAPIError.server(409, "This upload is aborted.")
        #expect(await vault.setback(of: cancelled, on: fresh, restarts: 0, asked: false, in: folder, now: first + 3600) == .fail)
        #expect(await vault.setback(of: cancelled, on: fresh, restarts: 0, asked: false, in: folder, now: first + day) == .startAgain)
        // A server that gives no more time says nothing of it: the end it began with stands.
        end = nil
        #expect(try await vault.readdressed(sealed, parts: [1]).expiresAt == first)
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
        // What says that it did not land, so that asking had no part in it; an answer that never came doesn't.
        #expect(UploadSetback.didNotLand(expired) && UploadSetback.didNotLand(DriveAPIError.notFound("Gone.")))
        #expect(!UploadSetback.didNotLand(DriveAPIError.transport("Offline")) && !UploadSetback.didNotLand(DriveAPIError.server(502, "Later")))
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
            #expect(await vault.writeDraft(typed, of: file, asked: store.generation, store: store))
            vault.close()
            try await Self.empties(vault, ["a name": file.name])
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
        third.close()
        #expect(current.vault(for: again) !== third, "closed by whoever held it")
    }

    /*
     * Files' locations of two families, on this process's shared vault. Fails if taking one location away closes the vault under
     * the other's, or if the session's end leaves it open, with the families' keys and names.
     */
    @Test func aFamilysLocationLetsGoOfTheVaultOnlyWithItsSession() throws {
        let server = try FakeDrive()
        let current = Vault.Current()
        let vault = current.vault(for: server.session)
        Vault.letGo(ofShared: vault, signedIn: server.session, current: current)
        #expect(!vault.isOver && current.vault(for: server.session) === vault)
        Vault.letGo(ofShared: vault, signedIn: nil, current: current)
        #expect(vault.isOver)
        let next = current.vault(for: server.session)
        Vault.letGo(ofShared: vault, signedIn: nil, current: current)
        #expect(!next.isOver && current.vault(for: server.session) === next, "the next session's stays")
    }
}
}

/* Answers in full, and not before whoever asked waits for it: one that is quicker is gone on with at once, and the session isn't ended between (`EndsBeforeItGoesOn`). */
private final class AnswersAtOnce: URLProtocol {
    static let answered = Mutex(false)
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let body = Data(request.url!.host() == "store.example" ? "ab".utf8 : #"{"workspaceId":"w","changeSeq":1}"#.utf8)
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: request.value(forHTTPHeaderField: "Range") == nil ? 200 : 206, httpVersion: nil,
                                                              headerFields: ["ETag": "\"part\"", "Content-Length": "\(body.count)"])!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: body)
        Thread.detachNewThread {
            Thread.sleep(forTimeInterval: 0.05)
            Self.answered.withLock { $0 = true }
            self.client?.urlProtocolDidFinishLoading(self)
        }
    }
    override func stopLoading() {}
}
/* Runs a request's caller, and ends the session once the answer is there for it to go on with. */
private final class EndsBeforeItGoesOn: TaskExecutor {
    private let queue = DispatchQueue(label: "ends-before-it-goes-on")
    private let end: @Sendable () -> Void
    init(_ end: @escaping @Sendable () -> Void) { self.end = end }
    func enqueue(_ job: consuming ExecutorJob) {
        let job = UnownedJob(job)
        if AnswersAtOnce.answered.withLock({ $0 }) { end() }
        queue.async { job.runSynchronously(on: self.asUnownedTaskExecutor()) }
    }
}
private final class NeverAnswers: URLProtocol {
    static let addresses = Mutex<[URL]>([])
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() { Self.addresses.withLock { $0.append(request.url!) } }
    override func stopLoading() {}
}

/* What answers filed in a vault, to file once more. */
private struct Filed: @unchecked Sendable {
    let proven: Set<String>, asked: [String: TakenAsk], roles: [String: [String: String]], taken: (number: Int, list: Task<[ShareMount], Error>)?
}
private extension Vault {
    func whatItFiled() -> Filed { Filed(proven: sentProven, asked: sentAsked, roles: shareRoles, taken: sharesTaken) }
    func file(_ held: Filed) { (sentProven, sentAsked, shareRoles, sharesTaken) = (held.proven, held.asked, held.roles, held.taken) }
    var asksHeld: Int { sentAsked.count + sentProven.count }
    var holdsShares: Bool { sharesTaken != nil }
    var holdsTrashList: Bool {
        var untried: [String] = []
        return heldTrash(&untried) != nil
    }
    func readSettings() async throws { _ = try await loadSettings() }
}
