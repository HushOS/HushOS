import Foundation
import HushOSCore
import Synchronization
import Testing
@testable import HushOSKit

/*
 * Photos sent to HushOS in batches (Vault+BackupUploads.swift), through the real Vault against FakeDrive. Going wrong shows photos
 * to people the person never agreed to, sends a long video over and over, or has the phone call a photo backed up that isn't.
 * Android's twin is BackupUploadsTest.kt; how the server's words are read is held in the core.
 */
extension Vault {
    fileprivate func use(backupPause: @escaping @Sendable (Double) async throws -> Void) { self.backupPause = backupPause }
}

private extension BackupFile {
    /* Where the photos of these tests lie. */
    var url: URL { if case .file(let url) = source { url } else { preconditionFailure("not on the disk") } }
}

extension OnFakeDrive {
@Suite struct BackupUploadsTests {
    private final class Here: @unchecked Sendable {
        let server: FakeDrive
        let routes: BatchRoutes
        let vault: Vault
        let folder = AppGroup.temporary.appendingPathComponent("backup-\(UUID().uuidString)")

        var place: BackupPlace { BackupPlace(space: server.workspace, folder: server.a) }

        init() async throws {
            let server = try FakeDrive()
            let routes = BatchRoutes(folder: { server.nodes[$0] }) { path, body in
                (try? server.answerLater("POST", parts: ["api", "drive"] + path.split(separator: "/").map(String.init), body: JSONSerialization.data(withJSONObject: body))) ?? (500, [:])
            }
            routes.takesPlace = { second, first in server.uploads[first] = server.uploads.removeValue(forKey: second) }
            (self.server, self.routes) = (server, routes)
            vault = try await Self.phone(server, accountKey)
            server.intercept = { method, path, body in try routes.answer(method, Array(path.dropFirst(2)), body) }
            await vault.use(backupPause: { _ in })
            _ = try await vault.listChildren(of: server.a)
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        }
        deinit { try? FileManager.default.removeItem(at: folder) }

        private let accountKey = Data(repeating: 7, count: 32)
        private static func phone(_ server: FakeDrive, _ accountKey: Data) async throws -> Vault {
            let vault = try await RotationTests().readyVault(server)
            await vault.adopt(accountKey: accountKey)
            return vault
        }
        /* The same account's vault after a start of the app. `accountKey`: another device may have changed it. */
        func started(accountKey: Data? = nil) async throws -> Vault { try await Self.phone(server, accountKey ?? self.accountKey) }

        func photo(_ text: String, _ name: String = "IMG_1.HEIC") throws -> BackupFile {
            let url = folder.appendingPathComponent(UUID().uuidString)
            try Data(text.utf8).write(to: url)
            return BackupFile(source: .file(url), name: name, mime: "image/heic")
        }
        /* As many batches as it takes. */
        func begin(_ photos: [BackupFile], _ audience: [String] = []) async throws -> [BackupBegun] {
            var all: [BackupBegun] = []
            while all.count < photos.count { all += try await vault.beginBackup(in: place, audience: audience, Array(photos[all.count...]), asking: {}) }
            return all
        }
        /* Sealed, and sent as the system does it: from the files alone. */
        func send(_ begun: BackupBegun) async throws -> BackupSent { try await Self.send(begun, vault, into: folder.appendingPathComponent(UUID().uuidString)) }
        static func send(_ begun: BackupBegun, _ vault: Vault, into parts: URL) async throws -> BackupSent {
            guard case .ready(let ready) = begun else { Issue.record("\(begun)"); throw CancellationError() }
            let upload = try await vault.sealBackup(ready, into: parts, asking: {})
            var etags: [String] = []
            for part in 1 ... upload.partCount {
                let url = try #require(upload.urls[part].flatMap(URL.init(string:)))
                etags.append(try await vault.api.putPart(url, data: try Data(contentsOf: parts.appendingPathComponent("part-\(part)"))))
            }
            return BackupSent(upload: upload, etags: etags)
        }
        func sent(_ photos: BackupFile..., audience: [String] = []) async throws -> [BackupSent] {
            var all: [BackupSent] = []
            for one in try await begin(photos, audience) { all.append(try await send(one)) }
            return all
        }
        /* The list the app keeps of those that wait, by their uploads. */
        nonisolated(unsafe) var kept: [String: BackupSent] = [:]
        func finish(_ photos: [BackupSent], _ audience: [String] = [], by other: Vault? = nil) async throws -> [BackupEnd] {
            try await (other ?? vault).finishBackup(photos, audience: { audience }, asking: {}) { kept[$0.upload.id] = $0 }
        }
        /* Another device changed the folder's keys. `heard`: this phone knows. */
        func keysChange(heard: Bool = true) async throws {
            try server.rekeyHeld(server.a)
            if heard { _ = try await vault.listChildren(of: server.root) }
        }

        /* Whether the version there now is on record under the key the file has. */
        func namesItsKey(_ id: String) throws -> Bool {
            let node = try #require(server.nodes[id])
            return try server.past?.names[try #require(node.currentVersion).id]
                == PastShelf.Name(keyId: base64urlEncode(bytes: historyKeyId(key: server.serverKeyForTests(id))), epoch: node.keyEpoch)
        }

        /* What another device reads of a photo: its name, and its bytes as the store has them. */
        func read(_ copy: PhotoCopy) async throws -> String {
            let other = try await RotationTests().readyVault(server)
            _ = try await other.listChildren(of: server.a)
            let item = try #require(await other.item(copy.id))
            let upload = try #require(server.uploads.first { $0.value["versionId"] as? String == copy.versionId }?.key)
            let content = try await other.openVersion(item).content
            return item.name + ": " + String(decoding: try chunkDecrypt(content: content, index: 0, ciphertext: try #require(server.stored["\(upload)/1"])), as: UTF8.self)
        }
        var there: Set<String> { Set(server.nodes.values.filter { $0.parentId == server.a && !$0.isFolder }.map(\.id)) }
    }

    private static func landed(_ end: BackupEnd) throws -> PhotoCopy {
        guard case .landed(let copy) = end else { Issue.record("\(end)"); throw CancellationError() }
        return copy
    }
    private static func stopped(_ why: BackupStop, _ kept: Bool) -> BackupEnd { .stopped(BackupRefused(why: why, kept: kept)) }
    private static func why(_ begun: BackupBegun) -> BackupStop? { if case .stopped(let why) = begun { why } else { nil } }

    /* Behind the last byte of a video of 512 MB there are parts that only hide how long it is. Fails if one of them isn't sealed: the system would have nothing to send for it. */
    @Test func aVeryLongVideoEndsInPartsOfNothing() async throws {
        let here = try await Here(), size: UInt64 = 512 << 20 + 5
        let url = here.folder.appendingPathComponent("film")
        try Data().write(to: url)
        let handle = try FileHandle(forWritingTo: url)
        try handle.truncate(atOffset: size)
        try handle.close()
        let file = BackupFile(source: .file(url), name: "1.MOV", mime: "video/quicktime", fingerprint: base64urlEncode(bytes: Data(count: 32)), large: true)
        guard case .ready(let ready) = try await here.begin([file])[0] else { Issue.record("it isn't begun"); return }
        #expect(ready.upload.partCount == 66)
        let its = LargeWaiting(parts: try await here.vault.largeParts(of: ready, Data(count: 65 * 32)), id: "1", era: "", mark: nil, blanked: false, source: "", etags: Array(repeating: "etag", count: 65))
        let parts = here.folder.appendingPathComponent("parts")
        let urls = try await here.vault.sealLarge(ready.upload, its, 1, of: size, into: parts, asking: {}) { asked, _ in #expect(asked.isEmpty) }
        #expect(Array(urls.keys) == [66])
        #expect(try Data(contentsOf: parts.appendingPathComponent("part-66")).count > 1 << 20)
    }

    /*
     * More photos than one request takes, and another device opens each. Fails if they go one at a time or through the routes
     * that ask nobody who may open the folder, if one is given another's name or bytes, or if one doesn't name its key: the next
     * key change would have to look for it.
     */
    @Test func aFolderOfPhotosGoesUpInBatches() async throws {
        let here = try await Here()
        here.server.past = PastShelf()
        var photos: [BackupSent] = []
        for one in try await here.begin((1 ... 51).map { try here.photo("photo \($0)", "IMG_\($0).HEIC") }) { photos.append(try await here.send(one)) }
        let ends = try await here.finish(photos).map(Self.landed)
        for at in [1, 2, 50, 51] { #expect(try await here.read(ends[at - 1]) == "IMG_\(at).HEIC: photo \(at)") }
        #expect(here.there.isSuperset(of: ends.map(\.id)) && Set(ends).count == 51)
        for end in ends { #expect(try here.namesItsKey(end.id)) }
        #expect(here.routes.count("begin-batch") == 2 && here.routes.count("complete-batch") == 2 && here.routes.alone == 0)
    }

    /* Fails if a second batch is begun before the first is in anybody's hands: the app closed then, nobody could send those. */
    @Test func oneBatchAtATime() async throws {
        let here = try await Here()
        #expect(try await here.vault.beginBackup(in: here.place, audience: [], (1 ... 51).map { try here.photo("photo \($0)") }, asking: {}).count == 50)
        #expect(here.routes.count("begin-batch") == 1)
        #expect(try await here.vault.beginBackup(in: here.place, audience: [], [], asking: {}).isEmpty)
    }

    /*
     * What the server began of a request without an answer is let go of by asking again, but for what is on the list;
     * nothing else is begun by that.
     */
    @Test func whatWasBegunUnheardIsLetGoOf() async throws {
        let here = try await Here()
        let asked = Mutex<[UnheardBegin]>([]), answered = Mutex<[String]>([])
        let notes = BackupNotes(asked: { one in asked.withLock { $0.append(one) } }, answered: { id in answered.withLock { $0.append(id) } })
        var full: String?
        here.routes.refuses = { id in if full == nil { full = id }; return id == full ? "over-quota" : nil }
        let photos = try ["full", "one", "two"].map { try here.photo($0) }
        let begun = try await here.vault.beginBackup(in: here.place, audience: [], photos, notes: notes, asking: {})
        guard case .ready(let one) = begun[1], case .ready = begun[2] else { Issue.record("\(begun)"); return }
        let note = try #require(asked.withLock { $0 }.first)
        #expect(asked.withLock { $0.count } == 1 && answered.withLock { $0 } == [note.id] && here.routes.held.count == 2)
        here.routes.refuses = { _ in nil }
        // The first one may still be under way, and begin the one that isn't there yet.
        #expect(await here.vault.dropAsked(note, but: [one.upload.id]) == false)
        #expect(await here.vault.dropAsked(note, but: [one.upload.id], now: note.at.addingTimeInterval(16 * 60)) == true)
        #expect(Array(here.routes.held.keys) == [one.upload.id] && here.server.begins.count == 2)
        // Nobody answers, and then it is too old for the server to hold anything.
        here.routes.instead = { _, _ in (503, ["message": "Down."]) }
        #expect(await here.vault.dropAsked(note, but: []) == nil)
        let count = here.routes.asked.count
        #expect(await here.vault.dropAsked(note, but: [], now: note.at.addingTimeInterval(61 * 3600)) == true)
        #expect(here.routes.asked.count == count)

        // It can't be noted: then the server isn't asked for room either.
        here.routes.instead = { _, _ in nil }
        let full2 = BackupNotes(asked: { _ in throw CocoaError(.fileWriteOutOfSpace) }, answered: { _ in })
        #expect(try await here.vault.beginBackup(in: here.place, audience: [], [here.photo("three")], notes: full2, asking: {}).map(Self.why) == [.later])
        #expect(here.routes.asked.count == count)
    }

    /*
     * The system stops the app as photos are begun. Fails if those begun before it hold room that nobody knows of: only the caller
     * can write them down, and nobody else is asked anything any more.
     */
    @Test func oneStoppedHalfwayLeavesNoRoomHeld() async throws {
        let here = try await Here()
        var failed: String?
        here.routes.refuses = { id in failed = failed ?? id; return id == failed ? "unavailable" : nil }
        await here.vault.use(backupPause: { _ in
            withUnsafeCurrentTask { $0?.cancel() }
            throw CancellationError()
        })
        func begins() -> Task<[BackupBegun], any Error> { Task { try await here.vault.beginBackup(in: here.place, audience: [], [here.photo("one"), here.photo("two")], asking: {}) } }
        let begun = try await begins().value
        #expect(begun.map(Self.why) == [.later, nil] && here.server.begins.count == 1)
        guard case .ready(let one) = begun[1] else { return }
        #expect(Array(here.routes.held.keys) == [one.upload.id])
        here.routes.refuses = { _ in "unavailable" }
        await #expect(throws: CancellationError.self) { _ = try await begins().value }
    }

    /* It is locked while the photos of a batch are read for their hashes, or sealed one after another. Fails if the rest is, or if the server hears of any. */
    @Test func aBatchGoesNoFurtherBehindTheLock() async throws {
        let here = try await Here(), photos = try (1 ... 4).map { try here.photo("photo \($0)") }
        for at in 1 ... 8 {
            nonisolated(unsafe) var asks = 0
            let turn = BackupTurn {
                asks += 1
                if asks >= at { throw SessionOver(locked: true) }
            }
            await #expect(throws: SessionOver.self, "\(at)") { try await BackupTurn.$current.withValue(turn) { _ = try await here.vault.beginBackup(in: here.place, audience: [], photos, asking: {}) } }
            #expect(asks == at && here.server.begins.isEmpty)
        }
    }

    /* The store fails for one photo of a batch. Fails if it is begun a second time under other ids, for the first may hold room by then. */
    @Test func oneTheStoreFailedForGoesAgainAsItWas() async throws {
        let here = try await Here()
        func files() -> [[Data]] {
            here.routes.asked.map { ($0.body["files"] as? [[String: Any]] ?? []).compactMap { try? JSONSerialization.data(withJSONObject: $0, options: .sortedKeys) } }
        }
        var first: String?
        var fails = 2
        here.routes.refuses = { id in
            first = first ?? id
            guard id == first, fails > 0 else { return nil }
            fails -= 1
            return "unavailable"
        }
        let begun = try await here.begin([here.photo("one"), here.photo("two")])
        #expect(begun.map(Self.why) == [nil, nil])
        #expect(files().map(\.count) == [2, 1, 1])
        #expect(Set(files().dropFirst().joined()) == [files()[0][0]], "the same request")
        here.routes.refuses = { _ in "unavailable" }
        #expect(try await here.begin([here.photo("three")]).map(Self.why) == [.later])
        #expect(here.routes.count("begin-batch") == 6, "and not for ever")
    }

    /* A video longer than one upload can be. Fails if the whole batch is refused for it, or if it is read through for that. */
    @Test func aVideoOfTooManyPartsHoldsUpNoOther() async throws {
        let here = try await Here()
        let video = try here.photo("")
        let file = try FileHandle(forWritingTo: video.url)
        try file.truncate(atOffset: 10_001 * 8 * 1_048_576)
        try file.close()
        #expect(try await here.begin([video, here.photo("one")]).map(Self.why) == [.tooLarge, nil])
    }

    /* Fails if photos go the old way to a server that can't hold them to who may open the folder. */
    @Test func aServerFromBeforeGetsNothing() async throws {
        let here = try await Here()
        here.routes.batches = false
        #expect(try await here.begin([here.photo("one")]).map(Self.why) == [.server])
        #expect(here.server.begins.isEmpty && here.routes.count("begin-batch") == 1 && here.routes.alone == 0)
    }

    /* Fails if one that is refused takes the others down with it, or if its answer is taken for another's. */
    @Test func eachIsAnsweredForItself() async throws {
        let here = try await Here()
        var full: String?
        here.routes.refuses = { id in if full == nil { full = id }; return id == full ? "over-quota" : nil }
        let begun = try await here.begin([here.photo("one"), here.photo("two")])
        #expect(Self.why(begun[0]) == .full)
        let photos = [try await here.send(begun[1])] + (try await here.sent(here.photo("three")))
        here.routes.refuses = { $0 == photos[0].upload.id ? "frozen" : nil }
        let ends = try await here.finish(photos)
        #expect(ends[0] == Self.stopped(.setAside, false))
        #expect(try await here.read(Self.landed(ends[1])) == "IMG_1.HEIC: three")
        #expect(here.routes.held.isEmpty, "what won't be finished keeps no room")
    }

    /* Fails if a photo is begun in a folder that somebody else can open, unknown to the person. */
    @Test func aFolderOthersCanOpenTakesNothingUnasked() async throws {
        let here = try await Here()
        here.routes.audiences[here.server.a] = ["somebody", "another"]
        #expect(try await here.begin([here.photo("one")]).map(Self.why) == [.audience])
        #expect(try await here.begin([here.photo("one")], ["another", "somebody"]).map(Self.why) == [nil])
    }

    /*
     * Somebody is let into the folder while a video goes up. It waits at the server, and once the person agreed it is finished
     * without a byte sent again, also by the app's next launch. Fails if it shows before, or is let go of.
     */
    @Test func oneThatWaitsIsFinishedLater() async throws {
        let here = try await Here()
        let before = here.there
        let photos = try await here.sent(here.photo("a long video"))
        here.routes.audiences[here.server.a] = ["somebody"]
        #expect(try await here.finish(photos) == [Self.stopped(.audience, true)])
        #expect(here.there == before && Array(here.routes.held.keys) == [photos[0].upload.id])
        let kept = try JSONDecoder().decode([BackupSent].self, from: JSONEncoder().encode(photos))
        let next = try await here.started()
        #expect(try await here.finish(kept, ["somebody"], by: next) == [.landed(photos[0].upload.copy)])
        #expect(try await here.read(photos[0].upload.copy) == "IMG_1.HEIC: a long video")
        #expect(here.routes.count("begin-batch") == 1)
    }

    /*
     * The server did its part and its answer was lost. Fails if the photo is there twice, if an upload is left behind, or if
     * one that landed is said not to have.
     */
    @Test func aLostAnswerIsAskedForAgain() async throws {
        let here = try await Here()
        let before = here.there
        var lost: Set<String> = []
        here.routes.loses = { lost.insert($0).inserted }
        let ends = try await here.finish(try await here.sent(here.photo("one"), here.photo("two"))).map(Self.landed)
        #expect(lost == ["begin-batch", "complete-batch"])
        #expect(here.there == before.union(ends.map(\.id)) && here.routes.held.isEmpty)
    }

    /*
     * The server is down as the bytes are all there. Fails if they are given up, or if it is asked without end; and too many
     * requests in a minute, whose code says something else of one file, is no reason to begin a photo again either.
     */
    @Test(arguments: [503, 429]) func noByteIsGivenUpForAServerThatIsDown(_ status: Int) async throws {
        let here = try await Here()
        let photos = try await here.sent(here.photo("one"))
        here.routes.instead = { _, _ in (status, ["code": status == 429 ? "conflict" : "down", "message": "No."]) }
        #expect(try await here.finish(photos) == [Self.stopped(.later, true)])
        #expect(here.routes.count("complete-batch") <= 3 && here.routes.held.count == 1)
        here.routes.instead = { _, _ in nil }
        #expect(try await here.finish(photos) == [.landed(photos[0].upload.copy)])
    }

    /* Fails if anything but the server's plain word on this very photo counts: the phone would call one backed up that isn't. */
    @Test func anAnswerForAnotherFileIsNone() async throws {
        let here = try await Here()
        let other = try Self.landed(try await here.finish(here.sent(here.photo("one")))[0])
        let photos = try await here.sent(here.photo("two"))
        let there = try JSONEncoder().encode(try #require(here.server.nodes[other.id]))
        let node = try #require(try JSONSerialization.jsonObject(with: there) as? [String: Any])
        let its = node.merging(["id": photos[0].upload.nodeId]) { $1 }
        for (what, said) in [
            ("another file", ["status": "completed", "node": node]),
            ("one of this name in another drive", ["status": "completed", "node": its.merging(["workspaceId": "55555555-0000-4000-8000-000000000005"]) { $1 }]),
            ("no word of the file at all", ["status": "completed"]),
            ("a word this app doesn't know", ["status": "waiting", "node": its]),
            ("the word of another request", ["status": "begun", "node": its]),
            ("a word in the file's place", ["status": "completed", "node": "gone"]),
            ("a list in the file's place", ["status": "completed", "node": [its]]),
            ("a file that can't be read", ["status": "completed", "node": ["id": photos[0].upload.nodeId]]),
            ("made just now, and nothing there", ["status": "completed", "node": NSNull()]),
            // `its` is the first photo's file under this one's id: another version.
            ("made just now, of other bytes", ["status": "completed", "node": its]),
            ("no word of when it was made", ["status": "completed", "node": its, "published": NSNull()]),
        ] as [(String, [String: Any])] {
            here.routes.instead = { _, _ in (200, ["results": [["published": true].merging(said) { $1 }.merging(["id": photos[0].upload.id]) { $1 }]]) }
            #expect(try await here.finish(photos) == [Self.stopped(.later, true)], "\(what)")
        }
        // One that can't be read holds up no other of its batch.
        here.routes.instead = { _, _ in nil }
        let some = try await here.sent(here.photo("four"), here.photo("five"))
        let fifth = its.merging(["id": some[1].upload.nodeId]) { $1 }
        here.routes.instead = { _, _ in (200, ["results": zip(some, ["gone", fifth] as [Any]).map { ["id": $0.upload.id, "status": "completed", "published": false, "node": $1] as [String: Any] }]) }
        #expect(try await here.finish(some) == [Self.stopped(.later, true), .landed(some[1].upload.copy)])
        // Each answer is good, and in the other's place.
        here.routes.instead = { _, _ in nil }
        let two = photos + (try await here.sent(here.photo("three")))
        here.routes.instead = { _, _ in (200, ["results": two.reversed().map { ["id": $0.upload.id, "status": "refused", "code": "frozen"] }]) }
        #expect(try await here.finish(two) == [Self.stopped(.later, true), Self.stopped(.later, true)])
    }

    /*
     * The photo landed, and no answer came. By the next look it was edited on another device, or deleted for good. Fails if the
     * phone waits for ever for the file as it sent it, or sends it again: it would be back in a folder it was deleted from.
     */
    @Test func whatBecameOfItSinceIsNotThisPhonesToMend() async throws {
        let here = try await Here()
        let photos = try await here.sent(here.photo("one"), here.photo("two"))
        here.routes.loses = { $0 == "complete-batch" }
        #expect(try await here.finish(photos) == [Self.stopped(.later, true), Self.stopped(.later, true)])
        here.routes.loses = { _ in false }
        let there = try JSONEncoder().encode(try #require(here.server.nodes[photos[0].upload.nodeId]))
        var edited = try #require(try JSONSerialization.jsonObject(with: there) as? [String: Any])
        let version = try #require(edited["currentVersion"] as? [String: Any])
        edited["currentVersion"] = version.merging(["id": "55555555-0000-4000-8000-000000000005"]) { $1 }
        let now = [edited, NSNull()] as [Any]
        here.routes.instead = { _, _ in (200, ["results": zip(photos, now).map { ["id": $0.upload.id, "status": "completed", "published": false, "node": $1] as [String: Any] }]) }
        #expect(try await here.finish(photos) == photos.map { .landed($0.upload.copy) })
    }

    /*
     * The server refuses a photo for good, or the person chooses another folder, and letting go of it gets no answer. Fails if the
     * caller is told that it is gone: nobody would ask again, and its room would be held for days.
     */
    @Test func oneLetGoOfWithoutAnAnswerStaysOnTheList() async throws {
        let here = try await Here()
        let photos = try await here.sent(here.photo("one"), here.photo("two"))
        here.routes.refuses = { $0 == photos[0].upload.id ? "frozen" : nil }
        // The second is a hotel's sign-in page.
        for page in [(503, ["message": "Down."]), (404, [:])] {
            here.routes.instead = { step, _ in step == "abort" ? page : nil }
            #expect(try await here.finish([photos[0]]) == [Self.stopped(.setAside, true)])
            #expect(await !here.vault.dropBackup(photos[1].upload))
        }
        #expect(here.routes.held.count == 2)
        here.routes.instead = { _, _ in nil }
        #expect(try await here.finish([photos[0]]) == [Self.stopped(.setAside, false)])
        #expect(await here.vault.dropBackup(photos[1].upload))
        #expect(here.routes.held.isEmpty)
    }

    /* The system stops the app while a photo is sealed. Fails if the server is asked anything more, or if the caller is told that it is let go of. */
    @Test func oneStoppedWhileItIsSealedStaysOnTheList() async throws {
        let here = try await Here()
        guard case .ready(let begun) = try await here.begin([here.photo("one")])[0] else { Issue.record("not begun"); return }
        let parts = here.folder.appendingPathComponent("parts")
        let sealing = Task {
            withUnsafeCurrentTask { $0?.cancel() }
            return try await BackupTurn.$current.withValue(BackupTurn()) {
                do { return try await here.vault.sealBackup(begun, into: parts, asking: {}) } catch {
                    #expect(await !here.vault.dropBackup(begun.upload))
                    throw error
                }
            }
        }
        await #expect(throws: CancellationError.self) { try await sealing.value }
        #expect(here.routes.held.count == 1)
        #expect(await here.vault.dropBackup(begun.upload))
        #expect(here.routes.held.isEmpty)
        #expect(here.routes.held.isEmpty)
    }

    /*
     * The same as photos are begun. Fails if a byte is sent on an answer that is about another upload: it would lie there under
     * a record that isn't its own.
     */
    @Test func anUploadThatIsNotThisPhotosTakesNoBytes() async throws {
        let here = try await Here()
        func answered(_ word: String = "begun", _ change: @escaping ([[String: Any]]) -> [[String: Any]]) {
            here.routes.instead = { _, body in
                let files = body["files"] as? [[String: Any]] ?? []
                let uploads = change(files.map { file in
                    ["id": "of-\(file["versionId"] ?? "")", "status": "open", "versionId": file["versionId"] ?? "", "nodeId": (file["node"] as? [String: Any])?["id"] ?? "", "chunkCount": file["chunkCount"] ?? 0]
                })
                return (200, ["results": zip(files, uploads).map { ["id": $0["versionId"] ?? "", "status": word, "upload": $1, "parts": [String]()] as [String: Any] }])
            }
        }
        func both() async throws -> [BackupStop?] { try await here.begin([here.photo("one"), here.photo("two")]).map(Self.why) }
        answered { $0.reversed() }
        #expect(try await both() == [.later, .later], "swapped")
        for (field, wrong) in [("versionId", "another"), ("nodeId", "another"), ("chunkCount", 2)] as [(String, Any)] {
            answered { $0.map { $0.merging([field: wrong]) { $1 } } }
            #expect(try await both() == [.later, .later], "\(field)")
        }
        for word in ["completed", "taken"] {
            answered(word) { $0 }
            #expect(try await both() == [.later, .later], "\(word)")
        }
        answered { $0 }
        #expect(try await both() == [nil, nil])
    }

    /*
     * The folder is gone, by the server's own word. Fails if the photos are asked about for ever, or if a hotel's sign-in page,
     * which says "not found" of everything, has the phone ask for another folder and give up what is sent already.
     */
    @Test func onlyTheServerSaysThatTheFolderIsGone() async throws {
        let here = try await Here()
        let photos = try await here.sent(here.photo("one"))
        for (status, page, why) in [(404, [:], BackupStop.later), (501, [:], .later), (404, ["code": "not-found", "message": "No."], .folderGone)] {
            here.routes.instead = { step, _ in step == "abort" ? nil : (status, page) }
            #expect(try await here.begin([here.photo("two")]).map(Self.why) == [why])
            #expect(try await here.finish(photos) == [Self.stopped(why, why == .later)])
        }
        #expect(here.routes.held.isEmpty)
    }

    /*
     * The person signs out while photos are begun, finished or given new keys. Fails if that is taken for the photos' trouble or the folder's:
     * the run would go on, or let go of what the next session finishes.
     */
    @Test(arguments: ["begin-batch", "complete-batch", "keep"]) func aSessionThatEndsEndsItAll(_ when: String) async throws {
        let here = try await Here()
        let photos = try await here.sent(here.photo("one"), here.photo("two")), more = try here.photo("three")
        here.routes.instead = { step, _ in
            if step == when { here.vault.close() }
            if step == "abort" { Issue.record("let go of") }
            return nil
        }
        if when == "keep" { try await here.keysChange() }
        await #expect(throws: SessionOver.self) {
            if when == "begin-batch" { _ = try await here.begin([more]) } else {
                _ = try await here.vault.finishBackup(photos, audience: { [] }, asking: {}) { _ in if when == "keep" { here.vault.close() } }
            }
        }
        #expect(here.routes.count("attach-batch") == 0)
    }

    /* The upload the server names is over already. Fails if bytes are sent for it. */
    @Test func anUploadThatIsOverTakesNoBytes() async throws {
        let here = try await Here()
        here.routes.instead = { _, body in
            let file = (body["files"] as? [[String: Any]])?.first ?? [:], id = file["versionId"] ?? "", node = (file["node"] as? [String: Any])?["id"] ?? ""
            return (200, ["results": [["id": id, "status": "begun", "parts": [String](), "upload": ["id": "over", "nodeId": node, "versionId": id, "status": "aborted", "chunkCount": 1] as [String: Any]] as [String: Any]]])
        }
        #expect(try await here.begin([here.photo("one")]).map(Self.why) == [.again])
    }

    /* The photo is edited as it goes up. Fails if other bytes are sent than its record speaks of. */
    @Test func aPhotoThatChangesOnTheWayIsNotSealed() async throws {
        let here = try await Here()
        let photo = try here.photo("as it was")
        let begun = try await here.begin([photo])[0]
        try Data("as it is!".utf8).write(to: photo.url)
        await #expect(throws: SourceChanged.self) { try await here.send(begun) }
        #expect(here.server.begins.count == 1 && here.server.stored.isEmpty)
    }

    /* A sign-out while a long video is sealed. Fails if the caller is given it all the same, and hands it to the system. */
    @Test func aSessionThatEndsWhileSealingGivesNothing() async throws {
        let here = try await Here()
        let url = here.folder.appendingPathComponent("video"), parts = here.folder.appendingPathComponent("parts")
        try Data(count: 64 << 20).write(to: url)
        guard case .ready(let begun) = try await here.begin([BackupFile(source: .file(url), name: "MOV_1.MOV", mime: "video/quicktime")])[0] else { Issue.record("not begun"); return }
        #expect(begun.upload.partCount >= 8)
        // Once the first part is there, with all the others still to come.
        let vault = here.vault, first = parts.appendingPathComponent("part-1").path
        DispatchQueue.global(qos: .userInitiated).async {
            let end = Date(timeIntervalSinceNow: 30)
            while !FileManager.default.fileExists(atPath: first), Date() < end { usleep(200) }
            vault.close()
        }
        await #expect(throws: SessionOver.self) { try await vault.sealBackup(begun, into: parts, asking: {}) }
    }

    enum Finishing: CaseIterable { case answered, unanswered, rekeyed }

    /*
     * The person turns backup off while more photos than one request takes become files. Fails if one more request goes out: the
     * next fifty, the same fifty once more because no answer came, or the ones that need new keys. And if the caller doesn't hear
     * of the first fifty, which are files.
     */
    @Test(arguments: Finishing.allCases) func whoMayOpenItIsAskedBeforeEachRequest(how: Finishing) async throws {
        let here = try await Here()
        let before = here.there.count
        var photos: [BackupSent] = []
        for one in try await here.begin((1 ... 51).map { try here.photo("photo \($0)") }) { photos.append(try await here.send(one)) }
        if how == .rekeyed { try await here.keysChange() }
        if how == .unanswered { here.routes.instead = { step, _ in step == "complete-batch" ? (503, ["message": "Down."]) : nil } }
        nonisolated(unsafe) var (asked, landed) = (0, 0)
        await #expect(throws: CocoaError.self) {
            try await here.vault.finishBackup(photos, audience: {
                asked += 1
                if asked > 1 { throw CocoaError(.userCancelled) }
                return []
            }, asking: {}, ended: { if case .landed = $1 { landed += 1 } }) { _ in }
        }
        #expect(here.routes.count("complete-batch") == 1 && here.routes.count("attach-batch") == 0)
        #expect(landed == (how == .answered ? 50 : 0) && here.there.count == before + landed)
    }

    /*
     * The person says no once a photo of two parts is read, or between the two. Fails if what was read is sealed all the same: it
     * would lie on the phone, ready for iOS to send.
     */
    @Test func whatWasReadIsSealedOnlyIfItStillMayBe() async throws {
        let here = try await Here(), text = String(repeating: "a photo ", count: 1_200_000)
        guard case .ready(let begun) = try await here.begin([here.photo(text)])[0] else { Issue.record("not begun"); return }
        #expect(begun.upload.partCount == 2)
        let parts = here.folder.appendingPathComponent("parts"), asked = Mutex(0)
        func sealed(noFrom: Int) async throws -> Int {
            asked.withLock { $0 = 0 }
            try? FileManager.default.removeItem(at: parts)
            _ = try? await here.vault.sealBackup(begun, into: parts) { if asked.withLock({ $0 += 1; return $0 }) >= noFrom { throw CancellationError() } }
            return try FileManager.default.contentsOfDirectory(atPath: parts.path).filter { $0.hasPrefix("part-") }.count
        }
        #expect(try await sealed(noFrom: .max) == 2)
        let all = asked.withLock { $0 }
        // Before a part is read, and before each piece of it is sealed.
        #expect(all > 4)
        #expect(try await sealed(noFrom: 1) == 0)
        #expect(try await sealed(noFrom: 2) == 0)
        #expect(try await sealed(noFrom: 3) == 0)
        #expect(try await sealed(noFrom: all) == 1)
    }

    /* He says no while the server is asked who can open the folder. Fails if they become files, for that was the last question. */
    @Test func theLastWordBeforeTheyAreFilesIsHis() async throws {
        let here = try await Here(), before = here.there.count
        let sent = try await here.sent(here.photo("one")), on = Mutex(true)
        await #expect(throws: CocoaError.self) {
            _ = try await here.vault.finishBackup(sent, audience: { [] }, refused: { _ in
                on.withLock { $0 = false }
                return [:]
            }, asking: { if !on.withLock({ $0 }) { throw CocoaError(.userCancelled) } }) { _ in }
        }
        #expect(here.routes.count("complete-batch") == 0 && here.there.count == before)
    }

    /* A sign-out before it is sealed. Fails if a long video is still written to the phone, for nobody. */
    @Test func nothingIsSealedAfterTheSession() async throws {
        let here = try await Here()
        guard case .ready(let begun) = try await here.begin([here.photo("one")])[0] else { Issue.record("not begun"); return }
        let parts = here.folder.appendingPathComponent("parts")
        here.vault.close()
        await #expect(throws: SessionOver.self) { try await here.vault.sealBackup(begun, into: parts, asking: {}) }
        #expect(!FileManager.default.fileExists(atPath: parts.path))
    }

    /*
     * The folder's keys change while photos wait, as when somebody is removed from it. Fails if one is sent a second time, is
     * given up because this phone hadn't heard of the change, or can't be opened by another device under its own name and bytes.
     * The app was started anew meanwhile: what gives them new keys is on its list. Or if one goes on naming the key it had.
     */
    @Test func keysThatChangeCostNoByte() async throws {
        let here = try await Here()
        here.server.past = PastShelf()
        let before = here.there
        let photos = try await here.sent(here.photo("one", "IMG_1.HEIC"), here.photo("two", "IMG_2.HEIC"))
        try await here.keysChange(heard: false)
        #expect(try await here.finish(photos) == [Self.stopped(.keys, true), Self.stopped(.keys, true)])
        let list = try JSONDecoder().decode([BackupSent].self, from: JSONEncoder().encode(photos.map { here.kept[$0.upload.id] ?? $0 }))
        let next = try await here.started()
        _ = try await next.listChildren(of: here.server.a)
        let ends = try await here.finish(list, by: next).map(Self.landed)
        #expect(try await here.read(ends[0]) == "IMG_1.HEIC: one")
        #expect(try await here.read(ends[1]) == "IMG_2.HEIC: two")
        for end in ends { #expect(try here.namesItsKey(end.id)) }
        #expect(ends.map(\.versionId) == photos.map(\.upload.versionId), "the same versions")
        #expect(here.there == before.union(ends.map(\.id)) && here.routes.held.isEmpty)
        #expect(here.routes.count("begin-batch") == 1, "sent again")
    }

    /*
     * The server gave a photo its new keys, and none of its answers came. Fails if the phone doesn't know the file for this
     * photo's afterwards, which would then be there twice. And one it failed for is asked for under the same id again.
     */
    @Test func newKeysWhoseAnswerIsLostAreTheSamePhotos() async throws {
        let here = try await Here()
        let before = here.there
        let photos = try await here.sent(here.photo("one"), here.photo("two"))
        try await here.keysChange()
        here.routes.refuses = { $0 == photos[1].upload.id && here.routes.count("attach-batch") > 0 ? "unavailable" : nil }
        here.routes.loses = { $0 == "attach-batch" }
        #expect(try await here.finish(photos) == [Self.stopped(.later, true), Self.stopped(.later, true)])
        #expect(here.there.count == before.count + 1)
        here.routes.loses = { _ in false }
        here.routes.refuses = { _ in nil }
        let ends = try await here.finish(photos.compactMap { here.kept[$0.upload.id] }).map(Self.landed)
        #expect(here.there == before.union(ends.map(\.id)))
        let asked = here.routes.asked.filter { $0.step == "attach-batch" }.flatMap { $0.body["uploads"] as? [[String: Any]] ?? [] }
            .compactMap { (($0["attach"] as? [String: Any])?["node"] as? [String: Any])?["id"] as? String }
        #expect(Set(asked) == Set(ends.map(\.id)), "one id for each")
    }

    /*
     * New keys come while the server still puts a long video together. Fails if the phone takes that for an upload somebody
     * cancelled: it would let go of the video and send every byte again.
     */
    @Test func newKeysThatComeTooEarlyCostNoByte() async throws {
        let here = try await Here()
        let before = here.there
        let photos = try await here.sent(here.photo("a long video"))
        try await here.keysChange()
        here.routes.instead = { step, _ in
            step != "attach-batch" ? nil : (200, ["results": [["id": photos[0].upload.id, "status": "refused", "code": "conflict", "message": "This upload is completing.",
                                                              "data": ["status": "completing"]] as [String: Any]]])
        }
        #expect(try await here.finish(photos) == [Self.stopped(.later, true)])
        here.routes.instead = { _, _ in nil }
        let end = try Self.landed(try await here.finish(photos.compactMap { here.kept[$0.upload.id] })[0])
        #expect(try await here.read(end) == "IMG_1.HEIC: a long video")
        #expect(here.there == before.union([end.id]) && here.routes.count("begin-batch") == 1)
    }

    /* The list can't take one photo's new place. Fails if the others wait for that, or if a run that is stopped goes on. */
    @Test func oneThatGetsNoNewKeysHoldsUpNoOther() async throws {
        let here = try await Here()
        let before = here.there
        let photos = try await here.sent(here.photo("one"), here.photo("two"))
        try await here.keysChange()
        await #expect(throws: CancellationError.self) { try await here.vault.finishBackup(photos, audience: { [] }, asking: {}) { _ in throw CancellationError() } }
        #expect(here.routes.count("attach-batch") == 0)
        let first = photos[0].upload.id
        let ends = try await here.vault.finishBackup(photos, audience: { [] }, asking: {}) { if $0.upload.id == first { throw CocoaError(.fileWriteOutOfSpace) } }
        #expect(ends[0] == Self.stopped(.later, true))
        #expect(here.there == before.union([try Self.landed(ends[1]).id]))
        #expect(try await here.finish([photos[0]]).map(Self.landed).count == 1)
        #expect(here.there.count == before.count + 2 && here.routes.count("begin-batch") == 1)
    }

    /* Somebody is let into the folder with the new keys. Fails if a photo shows there unasked, or is given up. */
    @Test func newKeysAskWhoMayOpenTheFolderToo() async throws {
        let here = try await Here()
        let before = here.there
        let photos = try await here.sent(here.photo("one"))
        try await here.keysChange()
        // Between the two requests: the first one heard of the keys alone.
        here.routes.instead = { step, _ in if step == "attach-batch" { here.routes.audiences[here.server.a] = ["somebody"] }; return nil }
        #expect(try await here.finish(photos) == [Self.stopped(.audience, true)])
        #expect(here.there == before)
        #expect(try await here.finish(photos.compactMap { here.kept[$0.upload.id] }, ["somebody"]).map(Self.landed).count == 1)
    }

    /*
     * The account's key was changed on another device while a photo waited, so what the phone kept of it doesn't open. Fails if a
     * file is made that nobody can open, if the photo waits for ever, or if it is there twice once it went from its beginning.
     */
    @Test func oneWhoseKeyIsLostGoesFromItsBeginning() async throws {
        let here = try await Here()
        let before = here.there
        let photos = try await here.sent(here.photo("one"))
        try await here.keysChange()
        let next = try await here.started(accountKey: Data(repeating: 8, count: 32))
        _ = try await next.listChildren(of: here.server.a)
        #expect(try await here.finish(photos, by: next) == [Self.stopped(.again, false)])
        #expect(here.there == before && here.routes.held.isEmpty)
        #expect(try await here.finish(here.sent(here.photo("one"))).map(Self.landed).count == 1)
        #expect(here.there.count == before.count + 1 && here.routes.held.isEmpty)
    }

    /*
     * A photo became a file under its new keys, the answer was lost, and then the account's key changed. Fails if the phone calls
     * it lost because it can't open what it kept: sent again, it would be there twice.
     */
    @Test func oneThatIsThereAlreadyNeedsNoKey() async throws {
        let here = try await Here()
        let before = here.there
        let photos = try await here.sent(here.photo("one"))
        try await here.keysChange()
        here.routes.loses = { $0 == "attach-batch" }
        #expect(try await here.finish(photos) == [Self.stopped(.later, true)])
        here.routes.loses = { _ in false }
        let next = try await here.started(accountKey: Data(repeating: 8, count: 32))
        _ = try await next.listChildren(of: here.server.a)
        let end = try await here.finish(photos.compactMap { here.kept[$0.upload.id] }, by: next).map(Self.landed)
        #expect(here.there == before.union(end.map(\.id)) && end.count == 1)
    }

    /* Fails if the app's list says a photo's name to whoever reads the phone's storage. */
    @Test func theListSaysNoName() async throws {
        let here = try await Here()
        let sent = try await here.sent(here.photo("one", "The harbour.HEIC"))
        #expect(!sent[0].upload.sealed.isEmpty && !String(decoding: sent[0].upload.sealed, as: UTF8.self).contains("harbour"))
    }

    /*
     * Into a family's folder: at an epoch the server gave, under keys this phone forgets for what never got there. Fails if
     * another phone can't open the photo, or if the ledger fills with the keys of files that don't exist.
     */
    @Test func aFamilyFolderTakesThemToo() async throws {
        let family = try FamilyFixture()
        let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
        let phone = try await family.phone(server), other = try await family.phone(server)
        defer { phone.done(); other.done() }
        for one in [phone, other] { guard case .accepted = await one.sync.sync(family.summary) else { Issue.record("not accepted"); return } }
        let routes = BatchRoutes(folder: { id in server.lock.withLock { server.tree[id] } }) { path, body in
            var request = URLRequest(url: URL(string: "https://family.test/api/drive/\(path)")!)
            request.httpMethod = "POST"
            return server.answer(request, body: try? JSONSerialization.data(withJSONObject: body))
        }
        // The fake's own single routes are asked through the same door: only what the phone sends is looked at.
        nonisolated(unsafe) var within = false, page = true
        server.keptRoute = { method, rest, sent, _ in
            if within { return nil }
            if page, rest.last == "epochs" { return (404, ["code": "not-found", "message": "No."]) }
            within = true
            defer { within = false }
            return (try? routes.answer(method, rest, sent)) ?? nil
        }
        let files = AppGroup.temporary.appendingPathComponent("backup-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: files, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: files) }
        func photo(_ text: String) throws -> BackupFile {
            let url = files.appendingPathComponent(UUID().uuidString)
            try Data(text.utf8).write(to: url)
            return BackupFile(source: .file(url), name: "IMG_1.HEIC", mime: "image/heic")
        }
        let place = BackupPlace(space: family.workspaceId, folder: family.rootId)
        _ = try await phone.vault.listChildren(of: family.rootId, in: family.workspaceId)
        var full: String?
        routes.refuses = { id in if full == nil { full = id }; return id == full ? "over-quota" : nil }
        #expect(try await phone.vault.beginBackup(in: place, audience: [], [photo("one")], asking: {}).map(Self.why) == [.later], "another request's 404 is no folder that is gone")
        page = false
        let begun = try await phone.vault.beginBackup(in: place, audience: [], [photo("no"), photo("yes"), photo("dropped")], asking: {})
        #expect(Self.why(begun[0]) == .full)
        let sent = try await Here.send(begun[1], phone.vault, into: files.appendingPathComponent("parts"))
        // A start of the app, before the family was checked: its folder is no drive of the person's own.
        let next = try await family.phone(server)
        defer { next.done() }
        let asked = routes.asked.count
        #expect(try await next.vault.finishBackup([sent], audience: { [] }, asking: {}) { _ in } == [Self.stopped(.keys, true)])
        #expect(routes.asked.count == asked, "nothing was asked")
        let copy = try Self.landed(try await phone.vault.finishBackup([sent], audience: { [] }, asking: {}) { _ in }[0])
        guard case .ready(let dropped) = begun[2] else { Issue.record("\(begun[2])"); return }
        await phone.vault.dropBackup(dropped.upload)
        let ids = (routes.asked[0].body["files"] as? [[String: Any]] ?? []).compactMap { ($0["node"] as? [String: Any])?["id"] as? String }
        var keys: [Bool] = []
        for id in ids { keys.append(phone.vault.areaLedger.nodeKey(workspaceId: family.workspaceId, nodeId: id) != nil) }
        #expect(keys == [false, true, false])
        // Held for new keys, and then refused for good; or not even on the list. No key stays of the file that isn't made.
        let waiting = try await Here.send(try await phone.vault.beginBackup(in: place, audience: [], [photo("new keys")], asking: {})[0], phone.vault, into: files.appendingPathComponent("more"))
        routes.instead = { step, _ in
            let said: [String: Any] = step == "complete-batch" ? ["code": "conflict", "data": ["conflicted": true]] : ["code": "frozen"]
            return step.hasSuffix("-batch") ? (200, ["results": [said.merging(["id": waiting.upload.id, "status": "refused", "message": "No."]) { $1 }]]) : nil
        }
        nonisolated(unsafe) var made: [String] = []
        #expect(try await phone.vault.finishBackup([waiting], audience: { [] }, asking: {}) { made.append($0.upload.nodeId); throw CocoaError(.fileWriteOutOfSpace) } == [Self.stopped(.later, true)])
        _ = try await phone.vault.finishBackup([waiting], audience: { [] }, asking: {}) { made.append($0.upload.nodeId) }
        #expect(made.count == 2 && !made.contains(waiting.upload.nodeId))
        for id in made { #expect(await phone.vault.areaLedger.nodeKey(workspaceId: family.workspaceId, nodeId: id) == nil) }
        _ = try await other.vault.listChildren(of: family.rootId, in: family.workspaceId)
        let item = try #require(await other.vault.item(copy.id))
        #expect(item.name == "IMG_1.HEIC")
        let part = try #require(server.putParts(sent.upload.id)[1])
        #expect(String(decoding: try chunkDecrypt(content: try await other.vault.openVersion(item).content, index: 0, ciphertext: part), as: UTF8.self) == "yes")
    }
}
}
