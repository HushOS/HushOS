import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * One damaged item is one row's problem (UnreadableItem.swift). Anyone who can write in a shared folder
 * can leave a row in it that no phone opens; its owner must still list the folder, change the keys of the
 * file beside it, copy, move and keep the rest, and keep the copies already here.
 */
extension FakeDrive {
    /* `id`'s name record replaced by bytes nothing opens, its version and place as they were. */
    func damage(_ id: String) {
        guard let node = nodes[id] else { return }
        nodes[id] = node.with(metadataEnvelope: base64urlEncode(bytes: Data(repeating: 1, count: 312)))
    }

    /* `id` moved into `folder` on another device, its key wrapped under that folder's. */
    func move(_ id: String, key: Data, into folder: String, parentKey: Data) throws {
        let wrapped = try nodeWrap(ctx: NodeKeyContext(workspaceId: workspace, nodeId: id, parentId: folder, parentKeyEpoch: 1, keyEpoch: 1), parentKey: parentKey, nodeKey: key)
        nodes[id] = nodes[id]!.with(parentId: .some(folder), keyEnvelope: base64urlEncode(bytes: wrapped))
    }

    /* A file made in `folder` by `writer`'s client, its key wrapped under the folder's. */
    func add(_ kind: NodeKind, named name: String, in folder: String, key parentKey: Data) throws -> (id: String, key: Data) {
        let (id, key) = (UUID().uuidString.lowercased(), try randomBytes(length: 32))
        let wrapped = try nodeWrap(ctx: NodeKeyContext(workspaceId: workspace, nodeId: id, parentId: folder, parentKeyEpoch: 1, keyEpoch: 1), parentKey: parentKey, nodeKey: key)
        let sealed = try metadataSeal(ctx: MetadataContext(workspaceId: workspace, nodeId: id, metadataVersion: 1), nodeKey: key,
                                      metadata: NodeMetadata(name: name, mime: nil, size: nil, modified: nil, attributes: [:]))
        nodes[id] = NodeView(id: id, workspaceId: workspace, parentId: folder, kind: kind == .folder ? "folder" : "file", keyEpoch: 1, parentKeyEpoch: 1,
                             keyEnvelope: base64urlEncode(bytes: wrapped), metadataVersion: 1, metadataEnvelope: base64urlEncode(bytes: sealed),
                             currentVersion: nil, trashedAt: nil, changeSeq: 1, createdAt: nil, updatedAt: nil)
        return (id, key)
    }
}

extension OnFakeDrive {
@Suite struct DamagedItemTests {
    /* A vault on the server that has listed A while everything in it opened, then nothing of A's files held. */
    private func vault(_ server: FakeDrive) async throws -> Vault {
        FakeDrive.current = server
        Auth.testTransport = FakeDrive.configuration
        let vault = Vault(api: DriveAPI(session: server.session, configuration: FakeDrive.configuration), session: server.session, account: CopyEpoch())
        await vault.adopt(workspace: WorkspaceView(workspaceId: server.workspace, changeSeq: nil, grant: nil, root: server.nodes[server.root]), key: server.workspaceKey)
        await vault.adopt(identity: server.identity)
        await vault.adopt(signers: try server.ownerTrusts())
        _ = try await vault.listChildren(of: server.root)
        return vault
    }

    /* The two files of A, the one the server lists first in front: a walk or a page meets the damaged one before the good one. */
    private func pair(_ server: FakeDrive) -> (damaged: String, good: String) {
        server.f < server.f2 ? (server.f, server.f2) : (server.f2, server.f)
    }

    // MARK: Listing

    /*
     * The damaged row is on the first page and the good one on the next: both pages are read, the good file
     * is listed and usable, and the damaged one is shown as that. Fails if one row fails the folder, if the
     * pages after it are never asked for, or if it disappears from the list.
     */
    @Test(arguments: ["name", "key", "key cut short"]) func aDamagedRowIsShownAndTheRestOfTheFolderIsListedPastItsPage(what: String) async throws {
        let server = try FakeDrive(sibling: true)
        let vault = try await vault(server)
        let (damaged, good) = pair(server)
        server.childrenPage = 1
        if what == "name" { server.damage(damaged) } else {
            server.nodes[damaged] = server.nodes[damaged]!.with(keyEnvelope: base64urlEncode(bytes: Data(repeating: 1, count: what == "key" ? 72 : 40)))
        }

        let found = try await vault.contents(of: server.a)
        #expect(found.items.map(\.id) == [good])
        #expect(found.unreadable.map(\.id.nodeId) == [damaged])
        #expect(await vault.nodeKey(good) != nil)
        // Nothing can be written to it: it has no row and no key here, and looking it up says why, never that it is gone.
        #expect(await vault.nodeKey(damaged) == nil)
        do {
            _ = try await vault.rename(damaged, to: "mine.txt")
            Issue.record("a row that doesn't open was written to")
        } catch {
            #expect(Damage.explains(error), "a row that is there was said to be \(error)")
        }
    }

    /* A row held from before keeps its last good name here when a newer one doesn't open. Fails if it turns into an unreadable one mid-session. */
    @Test func aRowHeldFromBeforeStays() async throws {
        let server = try FakeDrive(sibling: true)
        let vault = try await vault(server)
        _ = try await vault.listChildren(of: server.a)
        server.damage(server.f)
        let found = try await vault.contents(of: server.a)
        #expect(Set(found.items.map(\.name)) == ["f.txt", "f2.txt"] && found.unreadable.isEmpty)
    }

    /*
     * The same once the own drive answers from the catalogue: the feed's damaged row stays in its folder's
     * list, the folder is told, and a later row that opens takes its place. Fails if the catalogue drops it in silence.
     */
    @Test func theCatalogueShowsADamagedRowUntilOneThatOpensComes() async throws {
        let feed = try FeedServer(sibling: true)
        let server = feed.drive
        let tree = CatalogueFeedTests.newMirror()
        let vault = try await CatalogueFeedTests().vault(feed, at: tree)
        #expect(await vault.buildCatalogue())
        let whole = try #require(server.nodes[server.f])
        feed.damage(server.f, at: 8)
        #expect(try await vault.sync()?.contains(server.a) == true)
        var found = try await vault.contents(of: server.a)
        #expect(found.items.map(\.id) == [server.f2] && found.unreadable.map(\.id.nodeId) == [server.f])
        // Built again from the phone's own copy of the tree, as at the next launch.
        let later = Vault(api: vault.api, session: server.session, account: CopyEpoch())
        await later.adopt(workspace: WorkspaceView(workspaceId: server.workspace, changeSeq: nil, grant: nil, root: server.nodes[server.root]), key: server.workspaceKey)
        await later.useMirror(try #require(Mirror(url: tree)), page: 2)
        _ = await later.buildCatalogue()
        #expect(await later.catalogueUnreadable(of: server.a).map(\.id.nodeId) == [server.f])

        server.nodes[server.f] = whole
        feed.show(server.f, at: 9)
        _ = try await vault.sync()
        found = try await vault.contents(of: server.a)
        #expect(Set(found.items.map(\.id)) == [server.f, server.f2] && found.unreadable.isEmpty)
    }

    /* What waited for a folder that didn't open comes back with it. Fails if it is missing until the app starts again. */
    @Test func aFolderThatOpensAgainBringsWhatIsInside() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let whole = try #require(server.nodes[server.a])
        server.damage(server.a)
        let vault = try await CatalogueFeedTests().vault(feed)
        #expect(await vault.buildCatalogue())
        #expect(await vault.catalogueUnreadable(of: server.root).map(\.id.nodeId) == [server.a])
        #expect(await vault.item(server.f) == nil)
        server.nodes[server.a] = whole
        feed.show(server.a, at: 8)
        #expect(try await vault.sync()?.contains(server.f) == true)
        #expect(await vault.catalogueChildren(of: server.a)?.map(\.id) == [server.f])
    }

    // MARK: Key changes

    /*
     * A file's share ended, and an editor of its folder left a damaged row beside it that this phone never
     * opened: the file gets its new key. Fails if the folder is listed whole for the chain above the file.
     */
    @Test func aDamagedSiblingNeverStopsAFilesKeyChange() async throws {
        let server = try FakeDrive(sibling: true)
        let vault = try await vault(server)
        _ = try await vault.listChildren(of: server.a)
        let item = try #require(await vault.item(server.f2))
        await vault.forget(server.f)
        server.damage(server.f)

        let outcome = try await vault.rotate(item)
        #expect(outcome.rotated == 1)
        #expect(server.nodes[server.f2]?.keyEpoch == 2 && server.nodes[server.f]?.keyEpoch == 1)
        #expect(try server.record(server.f2) == "f2.txt")
        #expect(await vault.item(server.f) == nil)
    }

    /*
     * A damaged file below a folder whose share ended, first in the work and filling a page of it: the folder
     * and every other file get their keys, and the change is then said not to have finished. Fails if the walk stops
     * at the damaged one, if it starts over at its page for ever, or if it is reported done.
     */
    @Test(arguments: [nil, 1]) func aDamagedFileBelowLeavesTheOthersTheirNewKeys(batch: Int?) async throws {
        let server = try FakeDrive(sibling: true)
        let vault = try await vault(server)
        let (damaged, good) = pair(server)
        server.damage(damaged)
        server.batchSize = batch
        do {
            _ = try await vault.rotate(try #require(await vault.item(server.a)))
            Issue.record("a key change that left a file behind was reported done")
        } catch RotationError.stuck {
        }
        #expect(server.nodes[server.a]?.keyEpoch == 2 && server.nodes[good]?.keyEpoch == 2)
        #expect(server.nodes[damaged]?.keyEpoch == 1)
        let found = try await vault.contents(of: server.a)
        #expect(found.items.map(\.id) == [good] && found.unreadable.map(\.id.nodeId) == [damaged])
    }

    /* A file whose name opens and whose content key doesn't waits the same way, and never goes out with a version missing. */
    @Test func aFileWhoseVersionIsDamagedWaitsAndTheOthersGo() async throws {
        let server = try FakeDrive(sibling: true)
        let vault = try await vault(server)
        let (damaged, good) = pair(server)
        let version = try #require(server.nodes[damaged]?.currentVersion)
        server.nodes[damaged] = server.nodes[damaged]!.with(version: VersionView(
            id: version.id, objectId: version.objectId, contentKeyEnvelope: base64urlEncode(bytes: Data(repeating: 1, count: 96)), status: version.status,
            contentSuite: version.contentSuite, chunkCount: version.chunkCount, contentNonce: version.contentNonce, plaintextSize: nil, ciphertextSize: nil, readyAt: nil))
        await #expect(throws: RotationError.stuck) { _ = try await vault.rotate(try #require(await vault.item(server.a))) }
        #expect(server.nodes[good]?.keyEpoch == 2 && server.nodes[damaged]?.keyEpoch == 1)
        #expect(!server.rotationBatches.joined().contains(damaged))
    }

    /*
     * The app ends after the folder's new key lands and before its file's does. The next start knows only what the server serves: the
     * key before comes out of that, the file opens, and the change finishes. Fails if the key before lives only in memory (the file is skipped on every try).
     */
    @Test func aKeyChangeTheAppsEndStoppedGoesOnAtTheNextStart() async throws {
        let server = try FakeDrive()
        let first = try await vault(server)
        server.batchSize = 1
        server.failRotationSends = [2]
        await #expect(throws: (any Error).self) { _ = try await first.rotate(try #require(await first.item(server.a))) }
        #expect(server.nodes[server.a]?.keyEpoch == 2 && server.nodes[server.f]?.keyEpoch == 1)

        let next = try await vault(server)
        #expect(try await next.contents(of: server.a).items.map(\.name) == ["f.txt"])
        _ = try await next.rotate(try #require(await next.item(server.a)))
        #expect(server.nodes[server.f]?.keyEpoch == 2)
        #expect(try server.record(server.f) == "f.txt")
    }

    /*
     * A file the server takes only from a newer version of the app, first in the work: the other file gets its new key, and what is
     * said is that an update finishes it. Once it is taken, the change ends. Fails if it is said not to open here.
     */
    @Test(arguments: [nil, 1]) func aFileOnlyANewerAppCanSendWaitsForTheUpdate(batch: Int?) async throws {
        let server = try FakeDrive(sibling: true)
        let vault = try await vault(server)
        let (refused, good) = pair(server)
        server.batchSize = batch
        server.untaken[refused] = .max
        await #expect(throws: RotationError.outdated) { _ = try await vault.rotate(try #require(await vault.item(server.a))) }
        #expect(server.nodes[server.a]?.keyEpoch == 2 && server.nodes[good]?.keyEpoch == 2 && server.nodes[refused]?.keyEpoch == 1)
        #expect(server.freezes.isEmpty)
        #expect(try await vault.contents(of: server.a).items.map(\.id).sorted() == [refused, good].sorted())

        server.untaken[refused] = 1
        _ = try await vault.rotate(try #require(await vault.item(server.a)))
        #expect(server.nodes[refused]?.keyEpoch == 2)
    }

    /* A row in a later format waits for a newer app, though its bytes would open. Fails if it is sealed again as this app's format. */
    @Test func aLaterFormatIsNeverSealedAgain() async throws {
        let server = try FakeDrive(sibling: true)
        let vault = try await vault(server)
        server.nodes[server.f]?.envelopeSuite = 2
        await #expect(throws: RotationError.stuck) { _ = try await vault.rotate(try #require(await vault.item(server.a))) }
        #expect(server.nodes[server.f2]?.keyEpoch == 2)
        #expect(!server.rotationBatches.joined().contains(server.f))
    }

    // MARK: Copy

    /*
     * A folder with a damaged file and a good one, copied: the good one is copied, and the copy says one was
     * left out. Fails if the damaged one stops the rest, or if the copy is reported complete (the catalogue's
     * list of a folder has no row for it).
     */
    @Test(arguments: [false, true]) func aCopySaysWhatItLeftOut(fromCatalogue: Bool) async throws {
        let server = try FakeDrive(sibling: true)
        let vault = try await vault(server)
        _ = try await vault.listChildren(of: server.b)
        let (damaged, good) = pair(server)
        server.damage(damaged)
        if fromCatalogue {
            _ = try await vault.listChildren(of: server.a)
            await vault.fileClosed(try #require(server.nodes[damaged]))
        }
        await #expect(throws: ItemsLeftOut(of: "A", count: 1)) { _ = try await vault.copy(server.a, to: server.b) }
        let made = try #require(server.nodes.values.first { $0.parentId == server.b && $0.isFolder })
        let inside = server.nodes.values.filter { $0.parentId == made.id }
        #expect(try inside.map { try server.record($0.id) } == [try server.record(good)])
    }

    /* A file whose content key is cut short has a name and no content that opens: left out and counted, the next still copied. */
    @Test func aFileWhoseContentKeyIsCutShortStopsNoCopy() async throws {
        let server = try FakeDrive(sibling: true)
        let vault = try await vault(server)
        _ = try await vault.listChildren(of: server.b)
        // Copied in name order: the damaged one first.
        let version = try #require(server.nodes[server.f]?.currentVersion)
        server.nodes[server.f] = server.nodes[server.f]!.with(version: VersionView(
            id: version.id, objectId: version.objectId, contentKeyEnvelope: base64urlEncode(bytes: Data(repeating: 1, count: 20)), status: version.status,
            contentSuite: version.contentSuite, chunkCount: version.chunkCount, contentNonce: version.contentNonce, plaintextSize: nil, ciphertextSize: nil, readyAt: nil))
        await #expect(throws: ItemsLeftOut(of: "A", count: 1)) { _ = try await vault.copy(server.a, to: server.b) }
        let made = try #require(server.nodes.values.first { $0.parentId == server.b && $0.isFolder })
        #expect(try server.nodes.values.filter { $0.parentId == made.id }.map { try server.record($0.id) } == ["f2.txt"])
    }

    // MARK: Kept copies

    /* Kept in a folder of the test's own, with a file of its own drive kept from A. */
    private func keeping(_ vault: Vault, _ ids: [String], with folder: String? = nil, _ body: () async throws -> Void) async throws {
        try await Offline.$home.withValue(FileManager.default.temporaryDirectory.appendingPathComponent("kept-\(UUID().uuidString)", isDirectory: true)) {
            for id in ids {
                let item = try #require(await vault.item(id))
                try Offline.keepEarly(Offline.early(item, folder: folder), Data("kept".utf8))
            }
            try await body()
        }
    }

    private func onDisk(_ id: String) -> Bool {
        guard let entry = Offline.entries().first(where: { $0.id == id }) else { return false }
        return FileManager.default.fileExists(atPath: Offline.file(for: entry).path)
    }

    /*
     * A kept file's newest row doesn't open: its copy stays, through a refresh that has the whole feed and is asked about
     * every file. The same row in the Trash takes it, and so does its tombstone. Fails if a row that doesn't open
     * is taken for a deletion (the only good copy of the file there is, gone), or if a trashed file's copy outlives it; or if a
     * file's 404 is believed while the server doesn't answer for the drive it is in.
     */
    @Test(arguments: ["trashed", "purged"]) func aKeptCopyGoesOnlyWhenTheServerSaysItsFileIsGone(how: String) async throws {
        let feed = try FeedServer(sibling: true)
        let server = feed.drive
        let vault = try await CatalogueFeedTests().vault(feed)
        #expect(await vault.buildCatalogue())
        try await keeping(vault, [server.f, server.f2]) {
            feed.damage(server.f, at: 8)
            _ = try await vault.sync()
            _ = await vault.refreshOffline([server.f, server.f2])
            #expect(onDisk(server.f) && onDisk(server.f2))

            // Nothing about the file itself, asked of a catalogue that has no row for it (its folder's is on its way).
            server.intercept = { _, _, _ in (500, ["message": "busy"]) }
            await vault.forgetClosed(server.f)
            _ = await vault.refreshOffline([server.f])
            #expect(onDisk(server.f), "no answer took a copy")
            server.intercept = nil

            if how == "trashed" { feed.trash(server.f, at: 9) } else {
                feed.bury(server.f, at: 9)
                server.nodes[server.f] = nil
                server.intercept = { _, parts, _ in parts.last == "workspace" ? (500, ["message": "busy"]) : nil }
                _ = try await vault.sync()
                _ = await vault.refreshOffline([server.f])
                #expect(onDisk(server.f), "a 404 alone took a copy")
                let served = try Self.served(server)
                server.intercept = { _, parts, _ in
                    if parts.last == "versions" { return (404, ["message": "Not found."]) }
                    return parts.last == "workspace" ? (200, served) : nil
                }
                _ = await vault.refreshOffline([server.f])
                #expect(onDisk(server.f), "a proxy's 404 took a copy")
                server.intercept = { _, parts, _ in parts.last == "workspace" ? (200, served) : nil }
            }
            _ = try await vault.sync()
            _ = await vault.refreshOffline([server.f, server.f2])
            #expect(!onDisk(server.f) && onDisk(server.f2))
        }
    }

    /*
     * A kept folder with a damaged file, and a subfolder that no longer opens with a kept file in it: both copies
     * stay. A file that really left the folder goes. Fails if a walk that can't see a file takes it for one that left.
     */
    @Test func aKeptFolderKeepsWhatOnlyStoppedOpening() async throws {
        let server = try FakeDrive(sibling: true)
        let vault = try await vault(server)
        _ = try await vault.listChildren(of: server.a)
        let sub = try server.add(.folder, named: "Sub", in: server.a, key: try #require(await vault.nodeKey(server.a)))
        let inside = try server.add(.file, named: "inside.txt", in: sub.id, key: sub.key)
        server.nodes[inside.id] = server.nodes[inside.id]!.with(version: server.nodes[server.f]!.currentVersion)
        _ = try await vault.listChildren(of: server.a)
        _ = try await vault.listChildren(of: sub.id)
        try await keeping(vault, [server.f, server.f2, inside.id], with: server.a) {
            #expect(Offline.rememberFolder(try #require(await vault.item(server.a))))
            let kept = try #require(Offline.keptFolders().first)
            for id in [server.f, sub.id, inside.id] { await vault.forget(id) }
            server.damage(server.f)
            server.damage(sub.id)
            var found = try await vault.filesUnder(server.a)
            #expect(found.files.map(\.id) == [server.f2] && Set(found.unreadable.map(\.id.nodeId)) == [server.f, sub.id])
            #expect(await vault.leftKept(kept, found).isEmpty)

            // Out of A on another device, maybe into the folder that doesn't open: it stays until it is listed outside.
            let wrapped = try nodeWrap(ctx: NodeKeyContext(workspaceId: server.workspace, nodeId: server.f2, parentId: server.b, parentKeyEpoch: 1, keyEpoch: 1),
                                       parentKey: try #require(await vault.nodeKey(server.b)), nodeKey: try #require(await vault.nodeKey(server.f2)))
            let moved = server.nodes[server.f2]!.with(parentId: .some(server.b), keyEnvelope: base64urlEncode(bytes: wrapped))
            server.nodes[server.f2] = moved.with(parentId: .some(sub.id))
            found = try await vault.filesUnder(server.a)
            #expect(await vault.leftKept(kept, found).isEmpty, "a copy still in the kept folder went")
            server.nodes[server.f2] = moved
            _ = try await vault.listChildren(of: server.b)
            found = try await vault.filesUnder(server.a)
            #expect(await vault.leftKept(kept, found).map(\.id) == [server.f2])
        }
    }

    /* The workspace as the server serves it to its owner: with a key for this account (which none of these tests opens). */
    static func served(_ server: FakeDrive) throws -> Any {
        let grant = try workspaceGrantCreate(userId: server.session.userId, accountKey: try randomBytes(length: 32), workspaceId: server.workspace, keyVersion: 1)
        return try JSONSerialization.jsonObject(with: JSONEncoder().encode(CatalogueFeedTests.view(server, grant)))
    }

    /* The drive's feed, with nothing new in it. */
    static var quietFeed: [String: Any] { ["changes": [Any](), "nextCursor": 1, "hasMore": false, "resync": false] }

    /* What a server answers a kept folder's questions: the drive, its feed, the shares, and the folder. `foreign`: something in front of it says 404. */
    private struct Answers: Sendable {
        enum Answer: Sendable { case refuses, serves, foreign, none }
        var drive = Answer.serves
        var feed = Answer.serves
        var shares = Answer.serves
        var folder = Answer.refuses
        /* The folder's answer until the drive was asked for, if another. */
        var first: Answer?
        var listed = true
        /* The drive answers as another than the one opened here. */
        var another = false
        /* Whether the drive names a key for this account: its own, `null`, or nothing about one. */
        var grant: String? = "own"
    }

    /*
     * A kept folder, of this drive or of a share, that was answered 404 when it was listed. While the server refuses the drive
     * or the shares, or any of the questions gets no answer (offline half-way), its copies stay; so do they when the folder is
     * back by the second look. The folder's own 404, with what it is in served, says it is gone; so does a share the server
     * lists no more. Fails if a refusal of the whole, a proxy's 404, an answer that isn't the drive's, or silence deletes what
     * is kept on the phone, or if access that ended leaves it there; or if the listing's 404, whoever said it, counts as one of
     * the folder's two, or the drive opened here is taken for a share that ended when the server names another.
     */
    @Test(arguments: [false, true]) func aKeptFolderIsGoneOnlyByItsOwnAnswer(shared: Bool) async throws {
        let server = try FakeDrive()
        let theirs = UUID().uuidString.lowercased()
        let kept = Offline.KeptFolder(id: server.a, name: "A", workspaceId: shared ? theirs : server.workspace, keptAt: "", groupId: nil)
        nonisolated(unsafe) let workspace = try #require(try Self.served(server) as? [String: Any])
        let share = SharedWithMeView(id: "share-1", workspaceId: theirs, role: "viewer", keyEpoch: 1, shareEnvelope: "", prevShareEnvelope: nil, prevKeyEpoch: nil,
                                     createdAt: "", granter: .init(id: "eve", name: "Eve", email: "eve@example.com", encryptionPublicKey: ""), node: try #require(server.nodes[server.a]))
        let row = try JSONSerialization.jsonObject(with: JSONEncoder().encode(share))
        // Each time by a vault of its own: one that heard a refusal has let go of the drive.
        func gone(_ answers: Answers) async throws -> Bool {
            server.intercept = nil
            let vault = try await vault(server)
            nonisolated(unsafe) var askedDrive = false
            server.intercept = { _, parts, _ in
                func say(_ answer: Answers.Answer, _ body: Any) throws -> (Int, Any) {
                    switch answer {
                    case .refuses: return (404, ["message": "Not here.", "code": "not-found"])
                    case .serves: return (200, body)
                    case .foreign: return (404, ["message": "Not found."])
                    case .none: throw URLError(.networkConnectionLost)
                    }
                }
                switch parts.last {
                case "workspace":
                    askedDrive = true
                    var said = workspace
                    if answers.another { said["workspaceId"] = UUID().uuidString.lowercased() }
                    if answers.grant == nil { said["grant"] = nil } else if answers.grant == "null" { said["grant"] = NSNull() }
                    return try say(answers.drive, said)
                case "changes": return try say(answers.feed, Self.quietFeed)
                case "received": return try say(answers.shares, receivedByPerson(answers.listed ? [row] : []))
                case "children":
                    let answer = askedDrive ? answers.folder : answers.first ?? answers.folder
                    return answer == .serves ? nil : try say(answer, [:])
                default: return nil
                }
            }
            return await vault.keptFolderGone(kept)
        }
        #expect(try await gone(Answers()), "a folder deleted for good stayed")
        #expect(try await !gone(Answers(drive: .refuses)), "the drive refused took it")
        #expect(try await !gone(Answers(drive: .none)))
        #expect(try await !gone(Answers(feed: .refuses)), "the drive's feed refused took it")
        #expect(try await !gone(Answers(folder: .serves, first: .refuses)), "a folder that is back went")
        #expect(try await !gone(Answers(folder: .none, first: .refuses)))
        #expect(try await !gone(Answers(folder: .foreign, first: .refuses)), "a proxy's 404 took it")
        #expect(try await !gone(Answers(first: .serves)), "one 404 of its own took it")
        #expect(try await !gone(Answers(first: .foreign)), "a proxy's 404 counted as the first")
        #expect(try await !gone(Answers(listed: false, another: true)), "the drive opened here went as a share that ended")
        #expect(try await !gone(Answers(drive: .foreign)))
        #expect(try await !gone(Answers(grant: "null")), "a drive without a key for this account counted as served")
        #expect(try await !gone(Answers(grant: nil)), "an answer that isn't the drive's counted as served")
        if shared {
            #expect(try await !gone(Answers(shares: .refuses)), "the shares refused took it")
            #expect(try await !gone(Answers(shares: .none)))
            #expect(try await !gone(Answers(shares: .foreign)))
            #expect(try await gone(Answers(folder: .none, first: .refuses, listed: false)), "a share that ended left its copies")
        }
    }

    /*
     * An upload queued by an app before 2.0 may name the wrong owner. Its folder tells.
     * Fails if a file into another account's folder passes for this one's (it would be offered this drive), or if one of the
     * account's own goes: into a folder it has, has in the Trash or deleted for good, by a name the camera or a scan gives, or while a drive
     * refused as a whole, a proxy's 404, silence or a copy still filling is all there is to go by. Fails too if a folder somebody shares with
     * this account passes for its own, or if one found in the Trash only once the drive is served again takes the file.
     */
    @Test func anOlderUploadGoesOnlyWhenItsFolderWasNeverThisDrives() async throws {
        let feed = try FeedServer(sibling: true)
        let server = feed.drive
        // Deleted for good before this phone's copy was filled: it knows the folder by its marker alone.
        feed.bury(server.b, at: 8)
        let vault = try await CatalogueFeedTests().vault(feed)
        nonisolated(unsafe) let workspace = try Self.served(server)
        let theirs = UUID().uuidString.lowercased()
        func owns(_ folder: String, _ answer: (Int, [String: String])?, then: (Int, [String: String])? = nil, drive: Int = 200, named name: String = "2026-12-20-0A1B2C.jpeg") async throws -> Bool? {
            nonisolated(unsafe) var answer = answer
            server.intercept = { _, parts, _ in
                switch parts.last {
                case "workspace":
                    if let then { answer = then }
                    return drive == 200 ? (200, workspace) : (drive, ["message": "Not here.", "code": "not-found"])
                case "children":
                    guard let answer else { throw URLError(.networkConnectionLost) }
                    return answer
                default: return nil
                }
            }
            return try await vault.ownsOlderUpload(named: name, into: folder)
        }
        let refused = (404, ["message": "Not here.", "code": "not-found"])
        #expect(try await owns(theirs, refused) == nil, "a copy not filled yet decided it")
        #expect(await vault.buildCatalogue())

        // This account's: a folder it has, one it deleted for good, one in the Trash.
        #expect(try await owns(server.a, refused) == true)
        #expect(try await owns(server.b, refused) == true, "a folder deleted for good took its owner's file")
        #expect(try await owns(theirs, (409, ["message": "In the Trash.", "code": "trashed"])) == true)

        // Named as the camera or a scan names it: perhaps the only copy, perhaps another account's. It stays, and isn't offered.
        #expect(try await owns(theirs, refused, named: "2026-12-20-0A1B2C.jpg") == nil, "a photo taken here went, or was handed over")
        #expect(try await owns(theirs, refused, named: "Scan 2026-12-20 09.41.00.pdf") == nil, "a scan went, or was handed over")
        #expect(try await owns(server.b, refused, named: "2026-12-20-0A1B2C.jpg") == true, "the own drive's photo isn't offered Files")

        // Nobody's here.
        #expect(try await owns(theirs, refused) == false, "another account's file passed for this one's")
        #expect(try await owns(theirs, (404, ["message": "Not found."])) == nil, "a proxy's 404 decided it")
        #expect(try await owns(theirs, nil) == nil)

        // Refused with its whole drive at first, then found in the Trash.
        #expect(try await owns(theirs, refused, then: (409, ["message": "In the Trash.", "code": "trashed"])) == true, "a folder in the Trash took its owner's file")

        // Somebody shares it with this account, whose phone has listed it: its row and the folder it is in are here, and it is in their drive still.
        let sams = UUID().uuidString.lowercased()
        await vault.draw(Self.keptFolder(theirs, in: sams))
        #expect(try await owns(theirs, refused) == false, "a folder of somebody's share passed for this drive's")
        let inside = UUID().uuidString.lowercased()
        await vault.rememberParent(inside, parent: theirs)
        #expect(try await owns(inside, refused) == false, "a folder seen in somebody's share passed for this drive's")

        // Last, as a refusal takes the phone's copy with it: then nothing here says whose the folder is.
        #expect(try await owns(theirs, refused, drive: 404) == nil, "a drive refused as a whole decided it")
        #expect(try await owns(theirs, refused) == nil, "a file went without a copy to go by")
    }

    /*
     * A copy kept before its drive was recorded, or kept from a share, is never judged by this account's own drive: not by
     * its 404 for an id it doesn't have, and not by its own trashed row that carries the same id. Fails if either takes the copy.
     */
    @Test(arguments: [false, true]) func thisDrivesAnswersNeverTakeAnothersCopy(recorded: Bool) async throws {
        let feed = try FeedServer(sibling: true)
        let server = feed.drive
        let vault = try await CatalogueFeedTests().vault(feed)
        #expect(await vault.buildCatalogue())
        try await keeping(vault, [server.f]) {
            let kept = try #require(Offline.entries().first)
            // A share's file: of an id this drive has in its Trash, or one it never had.
            let id = recorded ? server.f : UUID().uuidString.lowercased()
            Offline.write([Offline.Entry(id: id, name: kept.name, versionId: kept.versionId, size: nil, mime: nil, keptAt: kept.keptAt,
                                         workspaceId: recorded ? UUID().uuidString.lowercased() : nil)])
            if recorded {
                feed.trash(server.f, at: 8)
                _ = try await vault.sync()
            }
            _ = await vault.refreshOffline([id])
            #expect(Offline.entries().map(\.id) == [id])
        }
    }

    private static func keptFolder(_ id: String, in drive: String) -> Opened {
        let node = NodeView(id: id, workspaceId: drive, parentId: "p", kind: "folder", keyEpoch: 1, parentKeyEpoch: 1, keyEnvelope: "", metadataVersion: 1, metadataEnvelope: "",
                            currentVersion: nil, trashedAt: nil, changeSeq: 1, createdAt: nil, updatedAt: nil)
        return Opened(node: node, metadata: NodeMetadata(name: id, mime: nil, size: nil, modified: nil, attributes: [:]), nodeKey: nil)
    }

    /*
     * Files, and folders, kept on their own from someone who still shares something. Fails if a copy outlives its own share, if no answer
     * or a refusal of the whole drive takes one, or if a file the server just listed, one of this drive's or a kept folder's
     * is judged here.
     */
    @Test(arguments: [(404, true), (404, false), (500, true)]) func aFileKeptFromAShareEndsWithItsOwnShare(status: Int, served: Bool) async throws {
        let server = try FakeDrive(sibling: true)
        let vault = try await vault(server)
        let sam = UUID().uuidString.lowercased()
        nonisolated(unsafe) let workspace = try Self.served(server)
        let share = SharedWithMeView(id: "share-1", workspaceId: sam, role: "viewer", keyEpoch: 1, shareEnvelope: "", prevShareEnvelope: nil, prevKeyEpoch: nil,
                                     createdAt: "", granter: .init(id: "sam", name: "Sam", email: "sam@example.com", encryptionPublicKey: ""), node: try #require(server.nodes[server.a]))
        nonisolated(unsafe) let row = try JSONSerialization.jsonObject(with: JSONEncoder().encode(share))
        let (listed, inside, withFolder, mine) = (UUID().uuidString.lowercased(), UUID().uuidString.lowercased(), UUID().uuidString.lowercased(), UUID().uuidString.lowercased())
        var asked: [String] = []
        server.intercept = { _, parts, _ in
            switch parts.last {
            case "workspace": return served ? (200, workspace) : (404, ["code": "not-found", "message": "x"])
            case "changes": return (200, Self.quietFeed)
            case "received": return (200, receivedByPerson([row]))
            case "versions", "children":
                asked.append(parts[parts.count - 2])
                return (status, ["code": status == 404 ? "not-found" : "busy", "message": "x"])
            default: return nil
            }
        }
        try await keeping(vault, []) {
            func entry(_ id: String, _ drive: String, folder: String? = nil) -> Offline.Entry {
                var made = Offline.Entry(id: id, name: "\(id).txt", versionId: "v", size: nil, mime: nil, keptAt: "2026-12-22T00:00:00Z", workspaceId: drive)
                made.folderId = folder
                return made
            }
            Offline.write([entry(listed, sam), entry(inside, sam), entry(withFolder, sam, folder: "k"), entry(mine, server.workspace)])
            func ended() async -> [Offline.KeptID] {
                var ended: [Offline.KeptID] = []
                for one in await vault.keptInDoubt(own: server.workspace, roots: [NodeRef(workspaceId: sam, nodeId: listed)])
                where await vault.keptGone(one.ref, isFolder: one.isFolder) { ended.append(one.kept) }
                return ended
            }
            #expect(await ended() == (status == 404 && served ? [Offline.KeptID(id: inside, workspaceId: sam)] : []))
            #expect(Set(asked) == [inside])
            // The same for folders, asked what is in them.
            asked = []
            Offline.write([])
            for (id, drive) in [(listed, sam), (inside, sam), (mine, server.workspace)] { Offline.rememberFolder(Self.keptFolder(id, in: drive)) }
            #expect(await ended() == (status == 404 && served ? [Offline.KeptID(id: inside, workspaceId: sam)] : []))
            #expect(Set(asked) == [inside])
        }
    }

    // MARK: Files

    /*
     * The own drive's feed for Files, one file of a folder damaged and the one beside it fine: the good one is updated,
     * only the damaged one leaves. Fails if a sibling's envelope answers for the file asked about (a deletion
     * Files then keeps, past its anchor).
     */
    @Test func filesIsToldOnlyOfTheItemThatDoesNotOpen() async throws {
        let feed = try FeedServer(sibling: true)
        let server = feed.drive
        feed.damage(server.f, at: 8)
        let vault = try await CatalogueFeedTests().vault(feed)
        let changes = try #require(try await vault.changes(since: 0))
        #expect(changes.deleted == [server.f])
        #expect(Set(changes.updated.map(\.id)) == [server.root, server.a, server.b, server.g, server.f2])
    }

    /*
     * A folder that doesn't open, with changes inside it: it leaves the location, nothing is said of what is in it, and
     * the batch answers, its cursor past them. Fails if a file is called deleted for its folder's envelope,
     * or if the location's feed stops for good at a folder inside one that doesn't open.
     */
    @Test func aDamagedFolderStallsNothingAndDeletesNothingInside() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        server.nodes[server.b] = server.nodes[server.b]!.with(parentId: .some(server.a))
        let vault = try await CatalogueFeedTests().vault(feed)
        feed.damage(server.a, at: 8)
        let changes = try #require(try await vault.changes(since: 0))
        #expect(changes.deleted == [server.a])
        #expect(changes.updated.map(\.id) == [server.root])
        #expect(changes.nextCursor == 8)
    }

    /*
     * A file moves out of its folder, and that folder goes to the Trash, between the feed being read and the folder being
     * listed: the batch is asked again, and the file is read from where it is now. Fails if its former folder's answer deletes it.
     */
    @Test func aFormerFoldersTrashNeverDeletesTheFileThatLeftIt() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        nonisolated(unsafe) let workspace = try Self.served(server)
        server.intercept = { _, parts, _ in parts.last == "workspace" ? (200, workspace) : nil }
        let vault = try await CatalogueFeedTests().vault(feed)
        #expect(await vault.buildCatalogue())
        _ = try await vault.listChildren(of: server.a)
        let (fKey, bKey) = (try #require(await vault.nodeKey(server.f)), try #require(await vault.nodeKey(server.b)))
        let held = feed.hold(request: feed.asked.count + 1)
        let batch = Task { try await vault.changes(since: 4) }
        await held.arrived()
        try server.move(server.f, key: fKey, into: server.b, parentKey: bKey)
        feed.show(server.f, at: 8)
        feed.trash(server.a, at: 9)
        server.trashed.insert(server.a)
        held.release()
        await #expect(throws: DriveAPIError.self) { _ = try await batch.value }
        let changes = try #require(try await vault.changes(since: 4))
        #expect(changes.deleted == [server.a])
        #expect(changes.updated.contains { $0.id == server.f && $0.node.parentId == server.b })
    }

    // MARK: The tree

    /*
     * X under A stops opening; another device repairs it, moves it under B and moves A into it. X leaves A's list, and the next change
     * to B ends. Fails if X's old place is kept because it didn't open there (B, X, A and X again, for ever).
     */
    @Test(.timeLimit(.minutes(10))) func aFolderRepairedElsewhereLeavesWhereItWas() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await CatalogueFeedTests().vault(feed)
        _ = try await vault.listChildren(of: server.root)
        let (aKey, bKey) = (try #require(await vault.nodeKey(server.a)), try #require(await vault.nodeKey(server.b)))
        let x = try server.add(.folder, named: "X", in: server.a, key: aKey)
        feed.show(x.id, at: 7)
        #expect(await vault.buildCatalogue())
        let whole = try #require(server.nodes[x.id])
        feed.damage(x.id, at: 8)
        _ = try await vault.sync()
        #expect(await vault.catalogueUnreadable(of: server.a).map(\.id.nodeId) == [x.id])

        server.nodes[x.id] = whole
        try server.move(x.id, key: x.key, into: server.b, parentKey: bKey)
        try server.move(server.a, key: aKey, into: x.id, parentKey: x.key)
        feed.show(x.id, at: 9)
        feed.show(server.a, at: 10)
        #expect(try await vault.sync()?.contains(server.a) == true)
        #expect(await vault.catalogueUnreadable(of: server.a).isEmpty)
        #expect(await vault.catalogueChildren(of: server.a)?.contains { $0.id == x.id } != true)
        feed.show(server.b, at: 11)
        _ = try await vault.sync()
        #expect(await vault.catalogueChildren(of: server.b)?.contains { $0.id == x.id } == true)
    }

    /*
     * A folder opened here, damaged after, and then put in the Trash: what is inside is out of Recent and search, and one
     * trashed by itself in it goes back to the top, not into it. Fails if a row that doesn't open has no trashed mark.
     */
    @Test func aTrashedFolderThatDoesNotOpenHidesWhatIsInside() async throws {
        let feed = try FeedServer(sibling: true)
        let server = feed.drive
        let vault = try await CatalogueFeedTests().vault(feed)
        #expect(await vault.buildCatalogue())
        feed.trash(server.f2, at: 8)
        feed.damage(server.a, at: 9)
        _ = try await vault.sync()
        #expect(await vault.catalogueAll().contains { $0.id == server.f })
        feed.trash(server.a, at: 10)
        _ = try await vault.sync()
        #expect(await !vault.catalogueAll().contains { $0.id == server.f })
        let trash = try await vault.trashList()
        #expect(trash.rows.map(\.id) == [server.f2] && trash.rows.first?.parentTrashed == true)
        #expect(trash.unread.map(\.id) == [server.a])
    }

    // MARK: Move to Trash

    /*
     * The one action a row that doesn't open takes: by its id in the drive it was listed in, with nothing sent but that drive. It leaves
     * its folder at once, the Trash says something in it isn't shown, and Undo puts it back where it was. Fails if it
     * can't be removed from a phone, if anything is sealed for it, or if the Trash is then said to be empty.
     */
    @Test func anUnreadableRowGoesToTheTrashAndComesBack() async throws {
        let feed = try FeedServer(sibling: true)
        let server = feed.drive
        let vault = try await CatalogueFeedTests().vault(feed)
        #expect(await vault.buildCatalogue())
        feed.damage(server.f, at: 8)
        _ = try await vault.sync()
        let row = try #require(try await vault.contents(of: server.a).unreadable.first)
        let sent = Sent()
        server.intercept = { method, parts, body in
            if method == "POST" { sent.add(parts.suffix(3).joined(separator: "/"), body) }
            return nil
        }
        try await vault.trash(row)
        #expect(try await vault.contents(of: server.a).unreadable.isEmpty)
        feed.show(server.f, at: 9)
        _ = try await vault.sync()
        #expect(try await vault.contents(of: server.a).unreadable.isEmpty)
        let trash = try await vault.trashList()
        #expect(trash.rows.isEmpty && !trash.isEmpty && trash.unread.map(\.id) == [server.f])

        try await vault.restore(row)
        feed.show(server.f, at: 10)
        _ = try await vault.sync()
        #expect(try await vault.contents(of: server.a).unreadable.map(\.id) == [row.id])
        #expect(sent.paths == ["nodes/\(server.f)/trash", "nodes/\(server.f)/restore"])
        #expect(sent.bodies.allSatisfy { $0 == ["workspaceId": server.workspace] })
    }

    final class Sent: @unchecked Sendable {
        private let lock = NSLock()
        private(set) var paths: [String] = []
        private(set) var bodies: [[String: String]] = []
        func add(_ path: String, _ body: [String: Any]) { lock.withLock { paths.append(path); bodies.append(body.mapValues { "\($0)" }) } }
    }

    // MARK: Links

    /* A folder shared by a link with a password, as its visitor's phone reaches it. */
    private func link(_ server: FakeDrive, to id: String, key: Data, password: String) throws -> LinkVault {
        let linkId = UUID().uuidString.lowercased()
        let made = try linkCreate(ctx: LinkContext(workspaceId: server.workspace, nodeId: id, keyEpoch: 1, linkId: linkId), nodeKey: key, password: password)
        FakeDrive.current = server
        server.intercept = { _, parts, _ in
            guard parts.count >= 4, parts[2] == "links" else { return nil }
            func json(_ node: NodeView) throws -> Any { try JSONSerialization.jsonObject(with: JSONEncoder().encode(node)) }
            if parts[3] == "open" {
                return (200, ["link": ["id": linkId, "workspaceId": server.workspace, "keyEpoch": 1, "hasPassword": true, "linkSalt": made.linkSalt,
                                       "linkEnvelope": made.linkEnvelope, "kdfVersion": Int(linkKdfVersion())] as [String: Any], "node": try json(server.nodes[id]!)])
            }
            let children = server.nodes.values.filter { $0.parentId == parts[4] }.sorted { $0.id < $1.id }
            return (200, ["folder": try json(server.nodes[parts[4]]!), "ancestors": [Any](), "children": try children.map(json), "nextCursor": NSNull()])
        }
        return try LinkVault(api: PublicAPI(origin: "https://drive.test", configuration: FakeDrive.configuration),
                             url: "https://drive.test/s/\(made.token)#\(made.secret)")
    }

    /*
     * The right password for a link whose top folder is damaged says the item is, a wrong one is still a wrong one, and one
     * damaged file in a folder behind a link leaves the rest listed. Fails if someone is asked for their password
     * again and again for a link no password opens.
     */
    @Test func aLinksPasswordIsWrongOnlyWhenItIs() async throws {
        let server = try FakeDrive(sibling: true)
        let vault = try await vault(server)
        let key = try #require(await vault.nodeKey(server.a))
        let (damaged, good) = pair(server)
        let visitor = try link(server, to: server.a, key: key, password: "right horse")
        server.damage(damaged)
        do {
            _ = try await visitor.open(password: "wrong horse")
            Issue.record("a wrong password opened a link")
        } catch {
            #expect(!(error is LinkItemUnreadable), "a wrong password was said to be a damaged item")
        }
        _ = try await visitor.open(password: "right horse")
        let found = try await visitor.contents(of: server.a)
        #expect(found.items.map(\.id) == [good] && found.unreadable.map(\.id.nodeId) == [damaged])

        server.damage(server.a)
        let another = try link(server, to: server.a, key: key, password: "right horse")
        await #expect(throws: LinkItemUnreadable.self) { _ = try await another.open(password: "right horse") }
    }

    // MARK: Moves across drives

    /*
     * A family's folder moved into one's own files, one of its files damaged: the photo moves, and the folder stays with
     * the damaged one, said in words rather than as done. Fails if the folder is made at the destination and nothing
     * follows, or if the source goes to the Trash with a file nobody moved.
     */
    @Test func aFolderMovedAcrossMovesWhatOpensAndStaysWithTheRest() async throws {
        let family = try FamilyFixture()
        let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
        let wrapped = try nodeWrap(ctx: NodeKeyContext(workspaceId: family.workspaceId, nodeId: family.photo.id, parentId: family.docs.id, parentKeyEpoch: 2, keyEpoch: 3),
                                   parentKey: family.docsKey, nodeKey: family.photoKey)
        let bad = try FamilyFixture.node(id: try newId(kind: .node, scopeId: family.workspaceId).id, in: family.workspaceId, parent: family.docs.id, parentKey: family.docsKey,
                                         key: try randomBytes(length: 32), kind: .file, name: "bad.txt", writer: family.creator, parentKeyEpoch: 2)
        server.put(family.docs, family.photo.with(parentId: .some(family.docs.id), parentKeyEpoch: 2, keyEnvelope: base64urlEncode(bytes: wrapped)),
                   bad.with(metadataEnvelope: base64urlEncode(bytes: Data(repeating: 1, count: 312))))
        server.objects[try #require(family.photo.currentVersion).id] = family.photoObject
        let phone = try await family.phone(server)
        defer { phone.done() }
        guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
        let vault = phone.vault
        _ = try await vault.children(of: family.rootId)

        do {
            _ = try await vault.relocate(family.docs.id, to: family.personalRoot.id)
            Issue.record("a move that left a file behind was reported done")
        } catch {
            #expect(error.localizedDescription == Vault.folderStayed("Docs", count: 1))
        }
        #expect(server.node(family.photo.id) == nil, "the photo beside a damaged file didn't move")
        #expect(server.node(bad.id)?.parentId == family.docs.id && server.node(bad.id)?.trashedAt == nil)
        #expect(server.node(family.docs.id)?.trashedAt == nil)
    }

    /* The family's Docs with the photo in it, as the server has them, and a phone that has listed both. */
    private func docs(_ body: (FamilyFixture, FamilyServer, Vault) async throws -> Void) async throws {
        let family = try FamilyFixture()
        let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
        let wrapped = try nodeWrap(ctx: NodeKeyContext(workspaceId: family.workspaceId, nodeId: family.photo.id, parentId: family.docs.id, parentKeyEpoch: 2, keyEpoch: 3),
                                   parentKey: family.docsKey, nodeKey: family.photoKey)
        server.put(family.docs, family.photo.with(parentId: .some(family.docs.id), parentKeyEpoch: 2, keyEnvelope: base64urlEncode(bytes: wrapped)))
        server.objects[try #require(family.photo.currentVersion).id] = family.photoObject
        let phone = try await family.phone(server)
        defer { phone.done() }
        guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
        _ = try await phone.vault.children(of: family.rootId)
        _ = try await phone.vault.children(of: family.docs.id, in: family.workspaceId)
        try await body(family, server, phone.vault)
    }

    /*
     * A photo this phone opened before its name record was replaced by one it can't open, its version the same: moved by itself or with its
     * folder, it stays. Fails if the row held from before is what is copied: the server sees the version named and deletes
     * the source, with a name and a history nobody copied.
     */
    @Test(arguments: [false, true]) func aMoveNeverDeletesAFileFromARowHeldFromBefore(withItsFolder: Bool) async throws {
        try await docs { family, server, vault in
            let photo = try #require(server.node(family.photo.id))
            server.put(photo.with(metadataVersion: photo.metadataVersion + 1, metadataEnvelope: base64urlEncode(bytes: Data(repeating: 1, count: 312))))
            await #expect(throws: (any Error).self) {
                _ = try await vault.relocate(withItsFolder ? family.docs.id : family.photo.id, to: family.personalRoot.id)
            }
            #expect(server.node(family.photo.id)?.trashedAt == nil && server.node(family.photo.id) != nil, "a file was deleted for a copy of what it was before")
            #expect(server.node(family.docs.id)?.trashedAt == nil)
            #expect(server.allBegins.isEmpty)
        }
    }

    /* An empty folder someone adds while the rest moves was never made at the destination: the source folder stays with it. */
    @Test func aFolderAddedWhileItsParentMovesIsNotTrashedWithIt() async throws {
        try await docs { family, server, vault in
            let added = try FamilyFixture.node(id: try newId(kind: .node, scopeId: family.workspaceId).id, in: family.workspaceId, parent: family.docs.id, parentKey: family.docsKey,
                                               key: try randomBytes(length: 32), kind: .folder, name: "New", writer: family.creator, parentKeyEpoch: 2)
            server.lock.withLock {
                server.manage.beforeAnswer = { _, path in
                    guard path.hasSuffix("/complete") else { return }
                    server.lock.withLock { server.manage.beforeAnswer = nil }
                    server.put(added)
                }
            }
            await #expect(throws: (any Error).self) { _ = try await vault.relocate(family.docs.id, to: family.personalRoot.id) }
            #expect(server.node(family.photo.id) == nil)
            #expect(server.node(family.docs.id)?.trashedAt == nil, "a folder nobody copied went to the Trash")
        }
    }

    // MARK: Families

    /*
     * The same in a family's folder, for its list and for its Files location: a damaged file beside a good one, and a
     * damaged folder with something in it. Fails if either hides the folder or stops the location's feed.
     */
    @Test func aFamilysFolderIsListedAndItsFeedGoesOnPastWhatIsDamaged() async throws {
        let s = try await FamilyFilesSourceTests.source()
        defer { s.phone.done() }
        s.server.lock.withLock { s.server.rotations.feedBySequence = true }
        _ = try await s.source.folders()
        let f = s.family
        let bytes = base64urlEncode(bytes: Data(repeating: 1, count: 312))
        func node(_ kind: NodeKind, in parent: String, _ parentKey: Data, _ key: Data, epoch: UInt64 = 1) throws -> NodeView {
            try FamilyFixture.node(id: try newId(kind: .node, scopeId: f.workspaceId).id, in: f.workspaceId, parent: parent, parentKey: parentKey, key: key, kind: kind,
                                   name: "x", writer: f.creator, parentKeyEpoch: epoch)
        }
        let folderKey = try randomBytes(length: 32)
        let file = try node(.file, in: f.rootId, f.rootKey, randomBytes(length: 32)).with(metadataEnvelope: bytes)
        let folder = try node(.folder, in: f.rootId, f.rootKey, folderKey).with(metadataEnvelope: bytes)
        let inside = try node(.file, in: folder.id, folderKey, randomBytes(length: 32))
        s.server.put(file, folder, inside)

        let listed = try await s.phone.vault.contents(of: f.rootId, in: f.workspaceId)
        #expect(listed.items.contains { $0.ref == f.photo.ref })
        #expect(listed.unreadable.map(\.id) == [folder.ref, file.ref])
        // What keeping the folder says it leaves out: the two that don't open, not what only waits behind one of them.
        try await s.phone.vault.pullFamily(f.workspaceId)
        #expect(await s.phone.vault.familyUnreadable(under: NodeRef(workspaceId: f.workspaceId, nodeId: f.rootId)) == 2)

        let changes = try #require(try await s.source.changes(since: FamilyAnchor(folders: [f.workspaceId: .init(root: f.rootId, cursor: 0)])))
        #expect(Set(changes.deleted) == [FamilyFileIds.item(file.ref), FamilyFileIds.item(folder.ref)])
        #expect(changes.updated.contains { $0.ref == f.photo.ref })
    }
}
}

extension Vault {
    /* As the catalogue holds a folder whose row for `node` came and didn't open. */
    func fileClosed(_ node: NodeView) {
        opened[node.ref] = nil
        markCatalogueReady()
        catalogueClosed[node.ref] = node
        // The crate's tree holds its row, as the feed brought it: only the opening failed here.
        _ = feedClient?.note(rows: [Self.shape(node)])
    }

    /* As a vault that has no row of it at all, opened or not. */
    func forgetClosed(_ id: String) { catalogueClosed = catalogueClosed.filter { $0.key.nodeId != id } }
}

private extension Vault {
    func draw(_ row: Opened) { opened[row.node.ref] = row }
}
