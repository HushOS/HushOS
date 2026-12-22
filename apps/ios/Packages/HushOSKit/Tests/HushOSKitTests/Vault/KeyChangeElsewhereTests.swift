import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * An upload into this person's own drive that the server refuses while a key change there hasn't reached the folder (409
 * `rotating`, another device walking it): it waits, as a family's does, and goes under the key the change gave the folder.
 * Against the fake drive, the change landing "elsewhere" during the wait, as the hand check of #674 met it on a device.
 */
extension OnFakeDrive {
@Suite struct KeyChangeElsewhereTests {
    func file() throws -> URL { try temporaryFile("late.txt", Data("marker-late".utf8)) }

    /* The first begin refused for a key change, as while another device walks it. */
    func refusingOnce(_ server: FakeDrive) {
        let refused = Tally()
        server.intercept = { method, parts, _ in
            guard method == "POST", parts.last == "uploads", refused.count == 0 else { return nil }
            refused.add()
            return (409, ["code": "rotating", "message": "HushOS is finishing a key change for this folder. Try again in a moment."])
        }
    }

    /*
     * Refused once while another device walks B's key change, which lands during the wait: the upload waits, then goes under
     * B's new key at its new epoch. Fails if an upload into the own drive fails at the first `rotating`, or is sealed again
     * under the folder's key from before (refused as stale until the wait gives up).
     */
    @Test func anUploadRefusedForAKeyChangeWaitsAndGoesUnderTheNewKey() async throws {
        let server = try FakeDrive()
        let vault = try await RotationTests().readyVault(server)
        _ = try await vault.listChildren(of: server.root)
        _ = try await vault.listChildren(of: server.b)
        refusingOnce(server)
        let clock = Clock(Date())
        let pauses = Tally()
        let sealed = try await vault.sealUpload(
            fileURL: try file(), name: "late.txt", mime: "text/plain", in: server.b, replacing: nil, thumbnail: nil, into: try temporaryFolder(),
            waiting: KeyChangeWait.Policy(pause: { _ in
                pauses.add()
                clock.advance(10 * 60)
                if pauses.count == 1 { try server.locked { try server.rekeyHeld(server.b) } }
            }, now: { clock.now })
        )
        #expect(pauses.count == 1)
        let node = try #require(server.begins.last?["node"] as? [String: Any])
        let epoch = try #require(server.nodes[server.b]?.keyEpoch)
        #expect((node["parentKeyEpoch"] as? NSNumber)?.uint64Value == epoch)
        let key = try nodeOpen(ctx: NodeKeyContext(workspaceId: server.workspace, nodeId: sealed.nodeId, parentId: server.b, parentKeyEpoch: epoch,
                                                   keyEpoch: try #require((node["keyEpoch"] as? NSNumber)?.uint64Value)),
                               parentKey: try #require(server.currentKey(server.b)), keyEnvelope: try base64urlDecode(value: try #require(node["keyEnvelope"] as? String)))
        #expect(key.count == 32)
    }

    /* What the queue's look at one file of its own came to (`Vault.sealQueued`); nil when it sealed it. */
    func look(_ vault: Vault, _ content: URL, in folder: String, replacing: String? = nil, over version: String? = nil,
              goesOver: @Sendable (String) async throws -> Void = { _ in }, since: Date?, now: Date) async throws -> Date? {
        switch try await vault.sealQueued(fileURL: content, name: "late.txt", mime: "text/plain", in: folder, replacingId: replacing, replacingVersionId: version,
                                          goesOver: goesOver, thumbnail: nil, into: content.deletingLastPathComponent(), since: since, now: { now }) {
        case .sealed: nil
        case .waits(let since): since
        }
    }

    /* A vault with nothing of this account open but the folders of the file replaced, as a launch or a sync leaves it. */
    func launched(_ server: FakeDrive) async throws -> Vault {
        let vault = try await RotationTests().readyVault(server)
        _ = try await vault.listChildren(of: server.root)
        _ = try await vault.listChildren(of: server.a)
        return vault
    }

    func refused(_ look: () async throws -> Date?) async -> String? {
        do { _ = try await look(); return nil } catch { return error.localizedDescription }
    }

    /*
     * Another device saves a newer version of the file while its replacement waits out a key change, and the app ends there. The
     * next pass, in a new process whose rows are the server's of now, never goes over it, and says why. So too for a record that
     * named no version (one an older app queued): the one its first look found is on it by then. Fails if each pass takes the
     * version it finds for the one to replace, and the other save is gone from the file unseen.
     */
    @Test(arguments: [true, false]) func aVersionSavedElsewhereDuringTheWaitIsNeverReplaced(named: Bool) async throws {
        let server = try FakeDrive()
        let vault = try await launched(server)
        refusingOnce(server)
        let content = try file()
        let start = Date(timeIntervalSince1970: 1_000_000)
        let kept = HookLog<String>()
        let since = try #require(try await look(vault, content, in: server.a, replacing: server.f, over: named ? server.fVersion : nil,
                                                goesOver: { kept.add($0) }, since: nil, now: start))
        #expect(kept.all == (named ? [] : [server.fVersion]))
        try server.locked { try server.rekeyHeld(server.f); try server.savedElsewhere(server.f) }
        let next = try await launched(server)
        let began = server.begins.count
        #expect(await refused { try await look(next, content, in: server.a, replacing: server.f, over: server.fVersion, since: since, now: start.addingTimeInterval(60)) } == KeyChangeWait.versionMoved)
        #expect(server.begins.count == began, "it was sent over the newer version")
        #expect(FileManager.default.fileExists(atPath: content.path))
    }

    /*
     * A record that names no version gets no answer at its first try, with no key change anywhere: the version its look found is
     * already on it, so one saved elsewhere before the next pass is never written over. And when that can't be written down,
     * nothing is sent. Fails if the version is kept only once the upload waits, or after it was begun.
     */
    @Test func theVersionAFirstLookFindsIsKeptBeforeAnythingIsSent() async throws {
        let server = try FakeDrive()
        let vault = try await launched(server)
        let content = try file()
        struct DiskFull: Error {}
        await #expect(throws: DiskFull.self) {
            _ = try await look(vault, content, in: server.a, replacing: server.f, goesOver: { _ in throw DiskFull() }, since: nil, now: Date())
        }
        #expect(server.begins.isEmpty)
        server.intercept = { method, parts, _ in method == "POST" && parts.last == "uploads" ? (503, ["message": "Busy."]) : nil }
        let kept = HookLog<String>()
        await #expect(throws: (any Error).self) {
            _ = try await look(vault, content, in: server.a, replacing: server.f, goesOver: { kept.add($0) }, since: nil, now: Date())
        }
        #expect(kept.all == [server.fVersion])
        server.intercept = nil
        _ = try server.locked { try server.savedElsewhere(server.f) }
        #expect(await refused { try await look(try await launched(server), content, in: server.a, replacing: server.f, over: kept.all.first, since: nil, now: Date()) } == KeyChangeWait.versionMoved)
        #expect(server.begins.isEmpty)
    }

    /*
     * A process that holds no row of the file, for a record that names no version: the version its one look finds is the one,
     * and a newer one another device saves as that look is answered is never replaced. Fails if the file is looked up twice and
     * the second answer is taken.
     */
    @Test func theFirstAnswerAboutAFileNotHeldIsTheVersionItGoesOver() async throws {
        let server = try FakeDrive()
        let vault = try await launched(server)
        // Its folder is known, as this device's index keeps it; its row isn't here.
        await vault.forget(server.f)
        #expect(await vault.item(server.f) == nil)
        let saved = Tally()
        await vault.listingPage {
            guard saved.count == 0 else { return }
            saved.add()
            _ = try? server.locked { try server.savedElsewhere(server.f) }
        }
        let kept = HookLog<String>()
        await #expect(throws: (any Error).self) {
            _ = try await look(vault, try file(), in: server.a, replacing: server.f, goesOver: { kept.add($0) }, since: nil, now: Date())
        }
        #expect(saved.count == 1 && server.nodes[server.f]?.currentVersion?.id != server.fVersion)
        #expect(kept.all == [server.fVersion])
        // Refused before anything of the newer version is replaced.
        #expect(server.begins.isEmpty)
    }

    /*
     * The same for a file in a folder someone shared with this person, which is in that person's drive (here the fake's; this
     * account's own is another). Fails if it is looked for in this account's own, which says it no longer exists.
     */
    @Test func aFileNotHeldInASharedFolderIsLookedUpInItsOwnersDrive() async throws {
        let server = try FakeDrive()
        let vault = try await launched(server)
        await vault.forget(server.f)
        await vault.adopt(workspace: WorkspaceView(workspaceId: UUID().uuidString.lowercased(), changeSeq: nil, grant: nil, root: nil), key: try randomBytes(length: 32))
        let kept = HookLog<String>()
        _ = try await look(vault, try file(), in: server.a, replacing: server.f, goesOver: { kept.add($0) }, since: nil, now: Date())
        #expect(kept.all == [server.fVersion])
        let sent = server.begins.compactMap { $0["node"] as? [String: Any] }
        #expect(sent.count == 1 && sent.first?["expectedVersionId"] as? String == server.fVersion)
    }

    /* The newer version came before the first look, with no wait: refused too. */
    @Test func aVersionSavedElsewhereBeforeTheFirstLookIsNeverReplaced() async throws {
        let server = try FakeDrive()
        try server.locked { try server.savedElsewhere(server.f) }
        let vault = try await launched(server)
        #expect(await refused { try await look(vault, try file(), in: server.a, replacing: server.f, over: server.fVersion, since: nil, now: Date()) } == KeyChangeWait.versionMoved)
        #expect(server.begins.isEmpty)
    }

    /* This phone's row is the one behind, and the person chose the version the server holds: it goes. Fails if a stale row alone refuses it. */
    @Test func aRowBehindTheChosenVersionIsReadAgainNotRefused() async throws {
        let server = try FakeDrive()
        let vault = try await launched(server)
        let chosen = try server.locked { try server.savedElsewhere(server.f) }
        #expect(await vault.item(server.f)?.node.currentVersion?.id == server.fVersion)
        #expect(try await look(vault, try file(), in: server.a, replacing: server.f, over: chosen, since: nil, now: Date()) == nil)
        #expect((server.begins.last?["node"] as? [String: Any])?["expectedVersionId"] as? String == chosen)
    }

    /*
     * The file is moved to another folder, and re-keyed, while its replacement waits: found by its node, it goes to the file
     * where it is, under its new key. Fails if it is looked for only where it was, and waits until it gives up.
     */
    @Test func aQueuedNewVersionFollowsItsFileMovedDuringTheWait() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await CatalogueFeedTests().vault(feed)
        #expect(await vault.buildCatalogue())
        refusingOnce(server)
        let content = try file()
        let start = Date(timeIntervalSince1970: 1_000_000)
        #expect(try await look(vault, content, in: server.a, replacing: server.f, over: server.fVersion, since: nil, now: start) == start)
        try server.locked { try server.movedElsewhere(server.f, to: server.b); try server.rekeyHeld(server.f) }
        feed.show(server.f, at: 9)
        #expect(try await look(vault, content, in: server.a, replacing: server.f, over: server.fVersion, since: start, now: start.addingTimeInterval(60)) == nil)
        let node = try #require(server.begins.last?["node"] as? [String: Any])
        // The screens still hear of the move the upload read from the feed. Fails if it keeps that to itself.
        #expect(try await vault.sync()?.contains(server.f) == true)
        #expect(node["expectedParentId"] as? String == server.b && (node["keyEpoch"] as? NSNumber)?.uint64Value == server.nodes[server.f]?.keyEpoch)
    }

    /*
     * After the first refusal the server lists the file with a record that doesn't open here: the replacement waits on, nothing
     * more sent, until its half hour is up. Fails if the older row this phone holds stands in for the one served, or if the
     * upload fails for good.
     */
    @Test func aFileThatDoesNotOpenAsServedIsWaitedForNeverReplacedFromAnOlderRow() async throws {
        let server = try FakeDrive()
        let vault = try await launched(server)
        refusingOnce(server)
        let content = try file()
        let start = Date(timeIntervalSince1970: 1_000_000)
        #expect(try await look(vault, content, in: server.a, replacing: server.f, over: server.fVersion, since: nil, now: start) == start)
        server.locked { server.unreadableRecord(server.f) }
        let began = server.begins.count
        #expect(try await look(vault, content, in: server.a, replacing: server.f, over: server.fVersion, since: start, now: start.addingTimeInterval(60)) == start)
        #expect(await refused { try await look(vault, content, in: server.a, replacing: server.f, over: server.fVersion, since: start, now: start.addingTimeInterval(1800)) } == KeyChangeWait.gaveUpOwn)
        #expect(server.begins.count == began)
    }

    /*
     * The queue looks at a file a key change holds: it comes back at once as waiting, its copy where it was, and the next file
     * goes meanwhile. Looked at again after the change landed, with the time it began waiting, it goes under the folder's new
     * key, begun once. Fails if the pass waits inside for it, loses its copy, or seals it under the key from before.
     */
    @Test func aQueuedFileHeldByAKeyChangeWaitsForALaterPassAndHoldsUpNothing() async throws {
        let server = try FakeDrive()
        let vault = try await RotationTests().readyVault(server)
        _ = try await vault.listChildren(of: server.root)
        _ = try await vault.listChildren(of: server.b)
        refusingOnce(server)
        let content = try file()
        let start = Date(timeIntervalSince1970: 1_000_000)
        let since = try await look(vault, content, in: server.b, since: nil, now: start)
        #expect(since == start)
        #expect(try FileManager.default.contentsOfDirectory(atPath: content.deletingLastPathComponent().path) == ["late.txt"])
        #expect(try Data(contentsOf: content) == Data("marker-late".utf8))
        #expect(try await look(vault, try file(), in: server.a, since: nil, now: start) == nil)

        try server.locked { try server.rekeyHeld(server.b) }
        let began = server.begins.count
        #expect(try await look(vault, content, in: server.b, since: since, now: start.addingTimeInterval(60)) == nil)
        #expect(server.begins.count == began + 1)
        let node = try #require(server.begins.last?["node"] as? [String: Any])
        #expect((node["parentKeyEpoch"] as? NSNumber)?.uint64Value == server.nodes[server.b]?.keyEpoch)
    }

    /* A new version held the same way goes under the file's new key. Fails if it is begun again under the key it had. */
    @Test func aQueuedNewVersionHeldByAKeyChangeGoesUnderTheNewKey() async throws {
        let server = try FakeDrive()
        let vault = try await RotationTests().readyVault(server)
        _ = try await vault.listChildren(of: server.root)
        _ = try await vault.listChildren(of: server.a)
        refusingOnce(server)
        let content = try file()
        let start = Date(timeIntervalSince1970: 1_000_000)
        let since = try await look(vault, content, in: server.a, replacing: server.f, since: nil, now: start)
        #expect(since == start)
        try server.locked { try server.rekeyHeld(server.f) }
        #expect(try await look(vault, content, in: server.a, replacing: server.f, since: since, now: start.addingTimeInterval(60)) == nil)
        let node = try #require(server.begins.last?["node"] as? [String: Any])
        #expect(node["id"] as? String == server.f && (node["keyEpoch"] as? NSNumber)?.uint64Value == server.nodes[server.f]?.keyEpoch)
    }

    /*
     * The half hour runs from the first refusal, over every pass: just before it, it still waits, and says when it began, not
     * when it was looked at; at it, it gives up, its copy kept for Retry. Fails if each pass starts the half hour again.
     */
    @Test func aQueuedFileGivesUpHalfAnHourAfterItsFirstRefusal() async throws {
        let server = try FakeDrive()
        let vault = try await RotationTests().readyVault(server)
        _ = try await vault.listChildren(of: server.root)
        server.intercept = { method, parts, _ in method == "POST" && parts.last == "uploads" ? (409, ["code": "rotating", "message": "Later."]) : nil }
        let content = try file()
        let start = Date(timeIntervalSince1970: 1_000_000)
        #expect(try await look(vault, content, in: server.b, since: start, now: start.addingTimeInterval(1799)) == start)
        do {
            _ = try await look(vault, content, in: server.b, since: start, now: start.addingTimeInterval(1800))
            Issue.record("it still waits")
        } catch {
            #expect(error.localizedDescription == KeyChangeWait.gaveUpOwn)
        }
        #expect(FileManager.default.fileExists(atPath: content.path))
    }

    /* Waited half an hour, it fails saying what it waited for, in words for the own drive. Fails if it names a family or a change elsewhere. */
    @Test func anUploadThatWaitsTooLongSaysWhy() async throws {
        let server = try FakeDrive()
        let vault = try await RotationTests().readyVault(server)
        _ = try await vault.listChildren(of: server.root)
        server.intercept = { method, parts, _ in
            method == "POST" && parts.last == "uploads" ? (409, ["code": "rotating", "message": "HushOS is finishing a key change for this folder. Try again in a moment."]) : nil
        }
        let clock = Clock(Date())
        do {
            _ = try await vault.sealUpload(fileURL: try file(), name: "late.txt", mime: "text/plain", in: server.b, replacing: nil, thumbnail: nil,
                                           into: try temporaryFolder(), waiting: KeyChangeWait.Policy(pause: { _ in clock.advance(10 * 60) }, now: { clock.now }))
            Issue.record("it went")
        } catch {
            #expect(error.localizedDescription == KeyChangeWait.gaveUpOwn)
        }
    }
}
}
