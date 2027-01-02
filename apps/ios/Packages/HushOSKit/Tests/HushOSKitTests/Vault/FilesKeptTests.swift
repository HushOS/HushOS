import Foundation
import HushOSClient
import HushOSCore
import Synchronization
import Testing
@testable import HushOSKit

/*
 * A file opened in the Files app out of the copy this phone keeps (Vault+FilesKept): the person's own drive, and a family's folder.
 * Every test asks both, unless it says why not. `World` is one phone whose app kept the two files and then ended, and the Files
 * extension that starts after it.
 */
extension OnFakeDrive {
@Suite struct FilesKeptTests {
    enum Drive: CaseIterable, Sendable { case own, family }

    /* A sealed file in a drive: `chunks` whole ones and a few bytes. */
    struct Sealed {
        let node: NodeView
        let content: Content
        let object: Data
        let bytes: Data

        /* The next version of a file there is, or its first. */
        init(_ node: NodeView, key: Data, chunks: UInt64 = 0, mark: UInt8 = 0) throws {
            let workspace = node.workspaceId
            let versionId = try newId(kind: .version, scopeId: workspace).id, objectId = try newId(kind: .object, scopeId: workspace).id
            let size = chunks * (8 << 20) + 4096
            content = Content(workspaceId: workspace, objectId: objectId, suite: HushOSCore.contentSuite(), key: try randomBytes(length: 32), nonce: try randomBytes(length: 16),
                              plaintextSize: size, thumbnailBytes: 0)
            var (bytes, object) = (Data(), Data())
            for index in 0 ... chunks {
                var plain = LargeFile.plain(index, Int(chunkLength(plaintextSize: size, index: index)))
                plain[0] = mark
                bytes += plain
                object += try chunkEncrypt(content: content, index: index, plaintext: plain)
            }
            (self.bytes, self.object) = (bytes, object)
            let envelope = try versionSeal(ctx: VersionContext(workspaceId: workspace, nodeId: node.id, versionId: versionId, objectId: objectId),
                                           nodeKey: key, contentKey: content.key, plaintextSize: size, thumbnailBytes: 0).envelope
            self.node = node.with(version: VersionView(id: versionId, objectId: objectId, contentKeyEnvelope: base64urlEncode(bytes: envelope), status: "ready",
                                                       contentSuite: content.suite, chunkCount: Int(chunks) + 1, contentNonce: base64urlEncode(bytes: content.nonce),
                                                       plaintextSize: nil, ciphertextSize: String(object.count), readyAt: "2026-10-18T10:00:00.000Z"))
        }
    }

    final class World: @unchecked Sendable {
        let family: FamilyFixture
        let server: FamilyServer
        let phone: FamilyFixture.Phone
        /* The vault of another location in the same process, as the extension makes it: the own drive and the families have one each. */
        let elsewhere: Vault
        let source: FamilyFilesSource
        let records: FamilyDomainRecords
        let domains: FamilyFilesDomains
        let shared: FamilyFilesSourceTests.Shared
        let base: URL, downloads: URL
        /* In the drive this test is of: a folder at the top, and the file in it. */
        let drive: Drive
        let top: NodeView, folder: NodeView
        let folderKey: Data, key = try! randomBytes(length: 32)
        var file: Sealed
        let settings: SettingsKeyEnvelope
        let gate = TemporaryCopies.copyGate(familyWorkspace: nil, account: CopyEpoch())
        var mirrorFile: URL { base.appendingPathComponent("mirror.sqlite") }
        var home: URL { base.appendingPathComponent("home", isDirectory: true) }
        var workspace: String { top.workspaceId }

        init(_ drive: Drive, chunks: UInt64 = 0) async throws {
            AppUpdate.nothingOwed(FamilyServer.origin)
            self.drive = drive
            base = FileManager.default.temporaryDirectory.appendingPathComponent("files-kept-\(UUID().uuidString)", isDirectory: true)
            downloads = base.appendingPathComponent("downloads", isDirectory: true)
            let f = try await onLargeStack { try FamilyFixture() }
            family = f
            server = f.server(chain: [f.r1, f.r2], pin: try f.pin(through: [f.r1, f.r2]))
            server.rotations.feedBySequence = true
            folderKey = drive == .own ? try randomBytes(length: 32) : f.docsKey
            top = drive == .own ? f.personalRoot : f.root
            folder = drive == .own ? try FamilyFixture.node(id: try newId(kind: .node, scopeId: f.personal).id, in: f.personal, parent: f.personalRoot.id, parentKey: f.personalRootKey,
                                                            key: folderKey, kind: .folder, name: "Papers", writer: f.member) : f.docs
            let bare = try FamilyFixture.node(id: try newId(kind: .node, scopeId: top.workspaceId).id, in: top.workspaceId, parent: folder.id, parentKey: folderKey, key: key, kind: .file,
                                              name: "Kept.txt", writer: drive == .own ? f.member : f.creator, parentKeyEpoch: folder.keyEpoch)
            file = try Sealed(bare, key: key, chunks: chunks)
            server.put(folder, file.node)
            server.objects[file.node.currentVersion!.id] = file.object
            settings = try settingsKeyCreate(userId: f.member.userId, accountKey: f.member.root).envelope
            try FileManager.default.createDirectory(at: base.appendingPathComponent("home"), withIntermediateDirectories: true)

            let records = FamilyDomainRecords(folder: base.appendingPathComponent("domains"), activity: .expired)
            self.records = records
            let shared = FamilyFilesSourceTests.Shared(nil)
            self.shared = shared
            domains = FamilyFilesDomains(records: records, manager: TestFamilyDomains(), sharedSession: { shared.session })
            phone = try await f.phone(server, filesDomains: domains)
            shared.session = await phone.vault.session
            await domains.accepted(f.groupId, name: "Lindqvist family", workspaces: [f.workspaceId], owner: AccountOwner(phone.vault.session), observed: records.generation(f.groupId),
                                   session: phone.vault.copySession).value
            let session = await phone.vault.session
            elsewhere = Vault(api: DriveAPI(session: session, configuration: Auth.testTransport!), session: session)
            source = FamilyFilesSource(groupId: f.groupId, vault: phone.vault, sync: phone.sync, records: records, temporary: downloads, sharedSession: { shared.session })
            await phone.vault.useMirror(try #require(Mirror(url: mirrorFile)), page: 100)
        }

        func done() {
            phone.done()
            try? FileManager.default.removeItem(at: base)
        }

        /* The app's own rows of the drive, as its last sync left them; a family's as an accepted check read them. */
        func synced(_ rows: [NodeView]? = nil, cursor: UInt64 = 50, whole: Bool = true, filling: UInt64? = nil, confirmed: Bool = true) throws {
            let mirror = try #require(Mirror(url: mirrorFile))
            let next = MirrorState(generation: 0, cursor: cursor, whole: whole, fillingFrom: filling)
            let puts = try (rows ?? [top, folder, file.node]).map { row in
                MirrorRow(shape: RowShape(id: row.id, parent: row.parentId, kind: row.isFolder ? .folder : .file, changeSeq: UInt64(row.changeSeq ?? 0), trashed: row.trashedAt != nil, keyEpoch: row.keyEpoch),
                          body: String(decoding: try JSONEncoder().encode(row), as: UTF8.self))
            }
            let count = drive == .family ? mirror.letGoes(of: workspace) : nil
            try #require(mirror.commit(workspace, MirrorBatch(expect: try #require(mirror.state(workspace)), clear: true, puts: puts, deletes: [], next: next), letGoes: count) == .committed)
            if drive == .family, confirmed, whole { try #require(mirror.confirm(workspace, at: next, letGoes: try #require(count))) }
        }

        var place: KeptPlace { place(of: file) }
        func place(of file: Sealed) -> KeptPlace {
            KeptPlace(workspace: workspace, node: file.node.id, version: file.node.currentVersion!.id, family: drive == .family ? family.groupId : nil)!
        }
        func store(_ step: @escaping (String) throws -> Void = { _ in }) -> KeptStore { KeptStore(userId: family.member.userId, step: step) }
        func storeKey() throws -> KeptFileKey { try store().makeKey(accountKey: family.member.root, served: settings) }
        var kept: URL { store().folder(place).appendingPathComponent("object") }

        /* "Keep on this phone", as the app leaves it. */
        func keep(_ file: Sealed? = nil, at place: KeptPlace? = nil, card metadataVersion: UInt64?? = nil) throws {
            let file = file ?? self.file, place = place ?? self.place(of: file)
            let key = try storeKey()
            let card = CopyCard(content: file.content, name: "Kept.txt", mime: "text/plain", modified: nil, sealedHere: false, metadataVersion: metadataVersion ?? file.node.metadataVersion)
            try file.object.write(to: try store().partial(place, file.content))
            _ = try store().place(card, at: place, key, RunControl(watchdogMillis: 30_000, clock: nil))
            try store().record(Offline.Entry(id: file.node.id, name: "Kept.txt", versionId: place.versionId, size: nil, mime: nil, keptAt: "2026-12-22T10:00:00Z",
                                             workspaceId: workspace, folderId: nil, groupId: drive == .family ? family.groupId : nil), key)
        }
        /* The file in the top folder, the same otherwise. */
        func moved() throws -> NodeView {
            try FamilyFixture.node(id: file.node.id, in: workspace, parent: top.id, parentKey: drive == .own ? family.personalRootKey : family.rootKey, key: key, kind: .file, name: "Kept.txt",
                                   writer: drive == .own ? family.member : family.creator, parentKeyEpoch: top.keyEpoch).with(version: file.node.currentVersion!)
        }
        /* "Remove download". */
        func unkeep() { do { try store().remove(place, try storeKey()) } catch { Issue.record(error) } }

        /* What Files asks for, and gets: the file's bytes. Opened once before by a listing, unless this extension just started. */
        func listed() async throws {
            if drive == .own {
                for row in [top, folder, file.node] { try await phone.vault.open(row) }
            } else {
                _ = try await source.children(of: top.ref)
                _ = try await source.children(of: folder.ref)
            }
        }
        @discardableResult
        func open(patience: Duration = .seconds(10), allowed: @escaping @Sendable () throws -> Void = {}) async throws -> (file: URL, item: Opened) {
            if drive == .own {
                let copy = try await phone.vault.contentsForFiles(file.node.id, in: downloads, patience: patience, allowed: allowed)
                return (copy.file, copy.item)
            }
            return try await source.download(file.node.ref, patience: patience, allowed: allowed)
        }
        func opens(patience: Duration = .seconds(10)) async throws -> Bool {
            let copy = try await open(patience: patience)
            return try Data(contentsOf: copy.file) == file.bytes && copy.item.node.currentVersion?.id == file.node.currentVersion?.id
        }

        /* A folder shown in Files. */
        @discardableResult
        func list(_ folder: NodeView) async throws -> Int {
            drive == .own ? try await phone.vault.listChildren(of: folder.id).children.count : try await source.children(of: folder.ref).count
        }

        /* Every request answers so; the store's too. */
        func answers(_ status: Int, _ body: [String: String] = ["message": "No."]) { server.lock.withLock { server.everything = { _, _ in (status, body) } } }
        func offline() { answers(0) }
        /* Only the file's address does. */
        func addressAnswers(_ status: Int, _ body: any Sendable) { answers(to: "/url", status, body) }
        func answers(to route: String, _ status: Int, _ body: any Sendable) {
            let said: @Sendable (String, String) -> (Int, Any)? = { _, path in
                guard path.hasSuffix(route) else { return nil }
                return (status, body as Any)
            }
            server.lock.withLock { server.everything = said }
        }
        /* What `code` says: "page" is not HushOS at all. */
        static func said(_ code: String) -> any Sendable {
            if code == "page" { return Data("<html>Sign in to the Wi-Fi</html>".utf8) }
            return code.isEmpty ? ["message": "No."] : ["message": "No.", "code": code]
        }
        /* How often the store was asked. */
        var stored: Int { server.lock.withLock { server.traffic.filter { $0.url.contains("store.test") }.count } }
        /* Every readable byte left of a file for Files, whole or part. */
        var plain: [String] {
            ((FileManager.default.enumerator(at: downloads, includingPropertiesForKeys: [.isRegularFileKey])?.allObjects as? [URL]) ?? [])
                .filter { (try? $0.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true }.map(\.lastPathComponent).sorted()
        }
        var readable: Int {
            ((FileManager.default.enumerator(at: downloads, includingPropertiesForKeys: [.fileSizeKey])?.allObjects as? [URL]) ?? [])
                .reduce(0) { $0 + ((try? $1.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])).map { $0.isRegularFile == true ? $0.fileSize ?? 0 : 0 } ?? 0) }
        }
        func handedOver(_ hook: (@Sendable () -> Void)?) async {
            guard drive == .own, let hook else { return await source.setLastAwait(hook) }
            await phone.vault.setBeforeHandOver { hook() }
        }
    }

    /* A phone with the file kept and its rows synced, and nothing asked by the extension yet. */
    private func on(_ drive: Drive, chunks: UInt64 = 0, kept: Bool = true, synced: Bool = true, _ body: (World) async throws -> Void) async throws {
        let world = try await World(drive, chunks: chunks)
        defer { world.done() }
        try await Offline.$home.withValue(world.home) {
            if kept { try world.keep() }
            if synced { try world.synced() }
            try await body(world)
        }
    }

    // MARK: Where the bytes come from

    /* The point of it all: nothing of the object is fetched again. Fails if a kept file is downloaded, with the server there or not. */
    @Test(arguments: Drive.allCases) func aKeptFileOpensWithoutBeingDownloadedAgain(drive: Drive) async throws {
        try await on(drive, chunks: 1) { world in
            try await world.listed()
            #expect(try await world.opens())
            #expect(world.stored == 0)
            #expect(world.server.count("/api/drive/versions/\(world.file.node.currentVersion!.id)/url") == 1, "the server wasn't asked whether it may be opened")
        }
    }

    /* An extension that has just started, with no network at all. */
    @Test(arguments: Drive.allCases) func aKeptFileOpensOffline(drive: Drive) async throws {
        try await on(drive, chunks: 1) { world in
            world.offline()
            #expect(try await world.opens())
            #expect(world.plain == ["content"])
            let item = try await world.open().item
            #expect(item.name == "Kept.txt" && item.id == world.file.node.id && item.size == UInt64(world.file.bytes.count))
        }
        try await on(drive, kept: false) { world in
            world.offline()
            await #expect(throws: (any Error).self) { try await world.open() }
            #expect(world.plain.isEmpty)
        }
    }

    /* Fails if a copy of an earlier version is given as the file: it would stay in Files as the newest. */
    @Test(arguments: Drive.allCases) func onlyTheVersionTheFileHasIsOpened(drive: Drive) async throws {
        try await on(drive, synced: false) { world in
            let next = try Sealed(world.file.node, key: world.key, mark: 9)
            world.server.put(next.node)
            world.server.objects[next.node.currentVersion!.id] = next.object
            world.file = next
            try world.synced()
            try await world.listed()
            #expect(try await world.opens())
            #expect(world.stored == 1)
            try FileManager.default.removeItem(at: world.downloads)
            world.offline()
            await #expect(throws: (any Error).self) { try await world.open() }
            #expect(world.plain.isEmpty)
        }
    }

    /* A changed byte, half a copy, and one that isn't this version's object: the person gets their file, and hears nothing of it. Offline nothing false is handed over. */
    @Test(arguments: Drive.allCases, ["changed", "half", "another's"]) func aDamagedCopyIsNeverHandedOver(drive: Drive, how: String) async throws {
        try await on(drive, chunks: 1, kept: how != "another's") { world in
            if how == "another's" { try world.keep(try Sealed(world.file.node, key: world.key, chunks: 1, mark: 9), at: world.place) } else {
                let handle = try FileHandle(forUpdating: world.kept)
                if how == "half" { try handle.truncate(atOffset: 8 << 20) } else {
                    try handle.seek(toOffset: (8 << 20) + 100)
                    try handle.write(contentsOf: Data([1, 2, 3, 4]))
                }
                try handle.close()
            }
            world.offline()
            let opened = Mutex<Set<UInt64>>([])
            await KeptObject.$whenProven.withValue({ index in opened.withLock { _ = $0.insert(index) } }) {
                await #expect(throws: (any Error).self) { try await world.open() }
            }
            #expect(!opened.withLock { $0 }.contains(1), "a chunk is opened that its tag doesn't prove")
            #expect(world.plain.isEmpty)
            world.server.lock.withLock { world.server.everything = nil }
            try await world.listed()
            #expect(try await world.opens())
            #expect(world.stored > 0)
        }
    }

    /*
     * The object changes between the reading that proved it and the one that is opened. Nothing in HushOS writes one in place; a
     * failing disk may answer differently. Fails if what is opened isn't what was proven, or if any of it stays, also where the
     * server, which has the rest, then hasn't got the object any more.
     */
    @Test(arguments: Drive.allCases, ["online", "offline", "object gone"]) func whatIsOpenedIsWhatWasProven(drive: Drive, how: String) async throws {
        try await on(drive, chunks: 1) { world in
            if how == "offline" { world.offline() } else { try await world.listed() }
            if how == "object gone" { world.answers(to: "/\(world.place.versionId)", 404, World.said("page")) }
            let kept = world.kept
            let changes: @Sendable (UInt64) -> Void = { index in
                guard index == 0, let handle = try? FileHandle(forUpdating: kept) else { return }
                // Near the end, so that most of the chunk is written by the time it shows.
                try? handle.seek(toOffset: 7 << 20)
                try? handle.write(contentsOf: Data([1, 2, 3, 4]))
                try? handle.close()
            }
            let copy = await KeptObject.$whenProven.withValue(changes) { try? await world.open() }
            if how == "online" {
                #expect(try copy.map { try Data(contentsOf: $0.file) } == world.file.bytes)
                #expect(world.stored == 2, "both chunks come from the server")
            } else { #expect(copy == nil && world.readable == 0) }
        }
    }

    /* "Remove download" while Files reads: with the server there the rest comes from it, without it nothing readable stays. */
    @Test(arguments: Drive.allCases, [true, false]) func removedWhileFilesReadsIt(drive: Drive, online: Bool) async throws {
        try await on(drive, chunks: 1) { world in
            if online { try await world.listed() } else { world.offline() }
            await world.phone.vault.setBeforeChunk { index in if index == 1 { Offline.$home.withValue(world.home) { world.unkeep() } } }
            if online {
                #expect(try await world.opens())
                #expect(world.stored == 1, "only what wasn't read by then is fetched")
            } else {
                await #expect(throws: (any Error).self) { try await world.open() }
                #expect(world.plain.isEmpty)
            }
        }
    }

    // MARK: What the server says

    /*
     * Each kind of answer to whether the file may be opened. No answer (nobody there, a server busy or failing) opens the kept copy;
     * an answer decides. Fails if a kept copy is a way around any of them, or if a busy server closes a file that is on the phone.
     */
    @Test(arguments: Drive.allCases, [
        (0, "", true), (408, "", true), (429, "rate-limited", true), (500, "", true), (503, "", true),
        // Something in between: a Wi-Fi sign-in, a proxy. HushOS says why, by a code this version may not know yet.
        (200, "page", true), (403, "page", true), (404, "page", true), (407, "page", true), (403, "new-code", false), (404, "new-code", false),
        (401, "", false), (403, "forbidden", false), (403, "held", false), (404, "not-found", false), (409, "stale", false), (409, "rotating", false),
        (410, "gone", false), (426, "unsupported", false), (501, "unsupported", false),
    ]) func anAnswerDecides(drive: Drive, answer: (status: Int, code: String, opens: Bool)) async throws {
        try await on(drive) { world in
            try await world.listed()
            world.addressAnswers(answer.status, World.said(answer.code))
            if answer.opens {
                #expect(try await world.opens(), "\(answer)")
                #expect(world.stored == 0)
            } else {
                await #expect(throws: (any Error).self, "\(answer)") { try await world.open() }
                #expect(world.plain.isEmpty, "\(answer)")
            }
        }
    }

    /* What goes wrong in the app itself, here a key it doesn't hold, is nobody's silence. Of the own drive: a family's has an error of its own. */
    @Test func aFailureOfTheAppsOwnIsNoSilence() async throws {
        try await on(.own) { world in
            try await world.listed()
            await world.phone.vault.dropKey(world.file.node.ref)
            await #expect(throws: (any Error).self) { try await world.open() }
            #expect(world.plain.isEmpty)
        }
    }

    /*
     * The same said of the family itself, by an extension that knows nothing yet, as it lists the families or once it has: left,
     * signed out, or too old for the server is not "no answer".
     */
    @Test(arguments: ["groups", "rosters"], [(401, "", false), (404, "not-member", false), (426, "unsupported", false), (501, "unsupported", false), (503, "", true),
                                             (200, "page", true), (403, "page", true)])
    func whatIsSaidOfTheFamilyDecides(asked: String, answer: (status: Int, code: String, opens: Bool)) async throws {
        try await on(.family) { world in
            world.answers(to: "/\(asked)", answer.status, World.said(answer.code))
            let opens = try? await world.opens()
            #expect(opens == (answer.opens ? true : nil), "\(answer)")
            #expect(answer.opens || world.plain.isEmpty)
        }
    }

    /*
     * What the extension itself heard since the app last ran, before it was started afresh without a network: the folder went to
     * the trash, was deleted for good, or the server said as the file was opened that it, or the folder it is in, isn't there. Fails if it opens again.
     */
    @Test(arguments: Drive.allCases, ["trashed", "deleted", "not there", "refused", "folder not there"]) func whatWentAsFilesHeardStaysGone(drive: Drive, how: String) async throws {
        try await on(drive, synced: false) { world in
            // Beside it in the folder, and asked for by nobody.
            let beside = try FamilyFixture.node(id: try newId(kind: .node, scopeId: world.workspace).id, in: world.workspace, parent: world.folder.id, parentKey: world.folderKey, key: world.key,
                                                kind: .file, name: "Beside.txt", writer: drive == .own ? world.family.member : world.family.creator, parentKeyEpoch: world.folder.keyEpoch)
            let rows = [world.top, world.folder, world.file.node, beside]
            try world.synced(rows)
            // An extension that has just started lists the folder first, and hears it there.
            if how != "folder not there" { try await world.listed() }
            world.phone.vault.hear()
            switch how {
            case "trashed":
                var gone = world.folder.with(trashedAt: "2026-12-01T00:00:00.000Z")
                while (gone.changeSeq ?? 0) <= 50 { gone = gone.with(trashedAt: "2026-12-01T00:00:00.000Z") }
                world.server.put(gone)
                let heard = drive == .own ? try await world.phone.vault.changes(since: 50) : try await world.phone.vault.familyChanges(in: world.workspace, since: 50)
                #expect(heard?.deleted.contains(gone.id) == true)
            case "deleted":
                let feed = ChangeFeed(changes: [NodeChange(kind: "tombstone", changeSeq: 51, node: nil, nodeId: world.folder.id, parentId: nil)], resync: false, nextCursor: 51, hasMore: false)
                world.answers(to: "/changes", 200, try JSONEncoder().encode(feed))
                let heard = drive == .own ? try await world.phone.vault.changes(since: 50) : try await world.phone.vault.familyChanges(in: world.workspace, since: 50)
                #expect(heard?.deleted == [world.folder.id])
            default:
                world.answers(to: how == "folder not there" ? "/nodes/\(world.folder.id)/children" : "/url", how == "refused" ? 403 : 404, World.said(how == "refused" ? "forbidden" : "not-found"))
                await #expect(throws: (any Error).self) { try await world.open() }
            }
            // Started afresh: what this phone has on its disk is all there is.
            world.offline()
            let mirror = try #require(Mirror(url: world.mirrorFile))
            #expect(mirror.chain(world.workspace, world.file.node.id) == nil)
            #expect((mirror.chain(world.workspace, beside.id) == nil) == (!["not there", "refused"].contains(how)), "what else is in the folder")
            await #expect(throws: (any Error).self) { try await world.open() }
            #expect(world.plain.isEmpty)
            // The app's own sync is past it, and has the file.
            try world.synced(rows, cursor: 100)
            mirror.settle(world.workspace, mirror.refused(world.workspace), gate: world.gate)
            #expect(mirror.chain(world.workspace, world.file.node.id) != nil)
        }
    }

    /* The app hears of a new name while the kept file is read offline. Fails if Files is given the name from before. */
    @Test(arguments: Drive.allCases) func aRenameWhileItIsReadIsTheNameGiven(drive: Drive) async throws {
        try await on(drive) { world in
            world.offline()
            let sealed = try metadataSeal(ctx: MetadataContext(workspaceId: world.workspace, nodeId: world.file.node.id, metadataVersion: 2), nodeKey: world.key,
                                          metadata: NodeMetadata(name: "Renamed.txt", mime: "text/plain", size: nil, modified: nil, attributes: [:]))
            let renamed = world.file.node.with(metadataVersion: 2, metadataEnvelope: base64urlEncode(bytes: sealed))
            await world.phone.vault.setBeforeChunk { _ in
                do {
                    try world.synced([world.top, world.folder, renamed], cursor: 60)
                    try world.store().renew(world.place, try world.storeKey()) { ($0.name, $0.metadataVersion) = ("Renamed.txt", 2); return true }
                } catch { Issue.record(error) }
            }
            #expect(try await world.open().item.name == "Renamed.txt")
        }
    }

    /*
     * A network that swallows everything: the kept copy opens after a while, and what the server says later is for nobody. Without
     * a kept copy the request keeps its own time. Fails if Files waits half a minute for a file that is on the phone, or gives up
     * early on one that isn't.
     */
    @Test(arguments: Drive.allCases) func aServerThatDoesNotAnswerIsNotWaitedForLong(drive: Drive) async throws {
        try await on(drive) { world in
            try await world.listed()
            world.server.lock.withLock { world.server.holds = { $0.url?.path.hasSuffix("/url") == true } }
            defer { world.server.heldRelease.signal() }
            let asked = ContinuousClock.now
            #expect(try await world.opens(patience: .milliseconds(200)))
            // The request itself gives up after half a minute or more.
            #expect(ContinuousClock.now - asked < .seconds(25))
            #expect(world.stored == 0)
        }
        try await on(drive, kept: false) { world in
            try await world.listed()
            world.server.lock.withLock { world.server.holds = { $0.url?.path.hasSuffix("/url") == true } }
            Task { try? await Task.sleep(for: .milliseconds(700)); world.server.heldRelease.signal() }
            #expect(try await world.opens(patience: .milliseconds(200)))
            #expect(world.stored == 1)
        }
    }

    /*
     * The server's no came in time, and what is made of it takes longer than a silence would be waited for: whether this app is too
     * old for the server is asked once more. Fails if the kept copy opens all the same.
     */
    @Test(arguments: Drive.allCases) func aNoThatCameInTimeDecidesHoweverLongItTakes(drive: Drive) async throws {
        try await on(drive) { world in
            try await world.listed()
            world.addressAnswers(426, World.said("unsupported"))
            world.server.lock.withLock { world.server.holds = { $0.url?.path.hasSuffix("/api/drive/workspace") == true } }
            Task { try? await Task.sleep(for: .milliseconds(1500)); world.server.heldRelease.signal() }
            await #expect(throws: (any Error).self) { try await world.open(patience: .milliseconds(300)) }
            #expect(world.server.count("/api/drive/workspace") > 0, "nothing was waited for")
            #expect(world.plain.isEmpty)
        }
    }

    /* The same whatever is asked after it. Fails if the limit's own word comes in its place, with which a copy opens. */
    @Test func aNoIsWaitedForWhateverIsAskedAfterIt() async throws {
        try await on(.own) { world in
            let (api, workspace, folder) = (world.phone.vault.api, world.workspace, world.folder.id)
            world.answers(to: "/children", 404, World.said("not-found"))
            await #expect {
                try await answered(within: .milliseconds(500)) {
                    do { _ = try await api.children(of: folder, workspaceId: workspace, after: nil) } catch {
                        try await Task.sleep(for: .milliseconds(1500))
                        throw error
                    }
                }
            } throws: { if case DriveAPIError.notFound = $0 { true } else { false } }
        }
    }

    /*
     * The file's address doesn't come, and meanwhile the server says no to something else Files asked. Fails if that no stops this
     * file's clock: it would open only once the request itself ends.
     */
    @Test(arguments: Drive.allCases) func aNoToSomethingElseStopsNoClock(drive: Drive) async throws {
        try await on(drive) { world in
            try await world.listed()
            let url = "/versions/\(world.place.versionId)/url"
            world.server.lock.withLock {
                world.server.everything = { _, path in path.hasSuffix("/url") || path.hasSuffix("/children") ? (403, ["message": "No.", "code": "forbidden"]) : nil }
            }
            world.server.lock.withLock { world.server.holds = { $0.url?.path.hasSuffix(url) == true } }
            let (api, workspace) = (world.phone.vault.api, world.workspace)
            let no = Task {
                #expect(await world.server.arrived())
                await #expect(throws: DriveAPIError.self) { try await api.children(of: UUID().uuidString, workspaceId: workspace, after: nil) }
            }
            // The address is answered once the copy is open, or after eight seconds for a clock that stopped.
            let answer = Task {
                await no.value
                try? await Task.sleep(for: .seconds(8))
                world.server.heldRelease.signal()
            }
            #expect(try await world.opens(patience: .seconds(2)))
            answer.cancel()
            await answer.value
        }
    }

    /*
     * Two files are opened by an extension that has just started, both waiting for the one request for the drive. The server says the
     * app is too old, and looking into that takes longer than the limit, and then nobody answers or the app is served after all. Fails
     * if either is given its copy: also one that came after the no was heard, and waits for the same request.
     */
    @Test(arguments: [false, true], [false, true]) func aNoToWhatFilesShareDecidesForEach(late: Bool, served: Bool) async throws {
        try await on(.own) { world in
            await world.phone.vault.adoptAsSaved()
            world.offline()
            #expect(try await world.opens(), "nothing here would open without the no")
            try FileManager.default.removeItem(at: world.downloads)
            // Never said to be too old: an app that is owed an update would not be looked into again.
            let asked = Mutex(0)
            world.server.lock.withLock {
                world.server.everything = { _, path in
                    guard path.hasSuffix("/api/drive/workspace") else { return nil }
                    let second = asked.withLock { $0 += 1; return $0 == 2 }
                    if second { return served ? (401, ["message": "No.", "code": "signed-out"]) : (0, [:]) }
                    return (426, ["message": "No.", "code": "unsupported"])
                }
            }
            let workspace: @Sendable (URLRequest) -> Bool = { $0.url?.path.hasSuffix("/api/drive/workspace") == true }
            world.server.lock.withLock { world.server.holds = workspace }
            func opening() -> Task<Bool, Never> { Task { (try? await world.open(patience: .seconds(1))) == nil } }
            var refused = [opening()]
            #expect(await world.server.arrived())
            if !late { refused.append(opening()) }
            // Both wait for it by now; the next request is the one that looks into the no.
            try await Task.sleep(for: .milliseconds(300))
            world.server.lock.withLock { world.server.holds = workspace }
            world.server.heldRelease.signal()
            #expect(await world.server.arrived())
            if late { refused.append(opening()) }
            // Longer than any of them waits.
            try await Task.sleep(for: .milliseconds(1500))
            world.server.heldRelease.signal()
            for one in refused { #expect(await one.value) }
            #expect(world.plain.isEmpty)
        }
    }

    /* What something else in the extension is told while a file's address is asked for, and whether that says no to the file too. */
    enum Heard: CaseIterable, Sendable {
        case tooOld, workspace, drive, unknownCode, family, families, familyFeed
        case proxy, thumbnails, trash, restore, restoreUnclear, otherFamily, newFamily

        static let ofTheirOwn = allCases.filter { ![.family, .families, .familyFeed].contains($0) }, ofAFamily: [Heard] = [.tooOld, .workspace, .family, .families, .familyFeed, .newFamily, .otherFamily, .drive]
        func closes(_ drive: Drive) -> Bool { [.tooOld, .unknownCode, .family, .families, .familyFeed, .restoreUnclear].contains(self) || [.drive, .workspace].contains(self) && drive == .own }
    }

    /*
     * A file's address gets no answer: no connection. Meanwhile another location's vault was told no to something else. Fails if the kept copy opens past a no to
     * every file (the app is too old, the drive or the family is refused), or stays shut for one that says nothing of it: about other
     * items, to a write alone, of another family, or of something in front of the server.
     */
    @Test(arguments: Heard.ofTheirOwn.map { (Drive.own, $0) } + Heard.ofAFamily.map { (.family, $0) })
    func aNoToAllIsTheAnswerWhereThereIsNoOther(drive: Drive, heard: Heard) async throws {
        try await on(drive) { world in
            try await world.listed()
            let (api, workspace, version, family) = (world.elsewhere.api, world.family.personal, world.place.versionId, world.family.groupId)
            let other = UUID().uuidString.lowercased(), looks = Mutex(0)
            func no(_ status: Int, _ code: String) -> (Int, [String: String]) { (status, ["message": "No.", "code": code]) }
            let (route, said): (String, (Int, [String: String])) = switch heard {
            case .tooOld, .workspace: ("/workspace", no(426, "unsupported"))
            case .families: ("/groups", no(403, "forbidden"))
            case .newFamily: ("/groups", no(403, "forbidden"))
            case .familyFeed: ("/changes", no(404, "not-found"))
            case .drive: ("/changes", no(404, "not-found"))
            case .unknownCode: ("/changes", no(404, "a-word-of-later"))
            case .proxy: ("/changes", (404, ["message": "no Route matched with those values"]))
            case .thumbnails: ("/thumbnails", no(404, "not-found"))
            case .trash: ("/trash-batch", no(403, "forbidden"))
            case .restore, .restoreUnclear: ("/restore", no(426, "unsupported"))
            case .family: ("/groups/\(family)", no(404, "not-member"))
            case .otherFamily: ("/groups/\(other)", no(404, "not-member"))
            }
            world.server.lock.withLock {
                world.server.everything = { _, path in
                    if path.hasSuffix("/versions/\(version)/url") { return (0, [:]) }
                    // Whether the app is too old: not at all, or no answer.
                    if path.hasSuffix("/workspace"), ![.tooOld, .workspace].contains(heard) || looks.withLock({ $0 += 1; return $0 > 1 }) {
                        return [.tooOld, .restoreUnclear].contains(heard) ? (0, [:]) : (401, ["message": "No.", "code": "signed-out"])
                    }
                    return path.hasSuffix(route) ? said : nil
                }
                world.server.holds = { $0.url?.path.hasSuffix("/versions/\(version)/url") == true }
            }
            let opening = Task { try await world.opens() }
            #expect(await world.server.arrived())
            await #expect(throws: (any Error).self) {
                switch heard {
                case .tooOld, .workspace: _ = try await api.workspace()
                case .families: _ = try await GroupsAPI(drive: api).listGroups()
                case .newFamily: _ = try await api.performDataPublic(try api.mutationPublic("/groups", body: ["name": "x"]))
                case .familyFeed: _ = try await api.changes(workspaceId: world.workspace, since: 0)
                case .drive, .unknownCode, .proxy: _ = try await api.changes(workspaceId: workspace, since: 0)
                case .thumbnails: _ = try await api.thumbnails(workspaceId: workspace, versionIds: [version])
                case .trash: _ = try await api.performDataPublic(try api.mutationPublic("/workspaces/\(workspace)/trash-batch", body: ["nodeIds": [other]]))
                case .restore, .restoreUnclear: _ = try await api.performDataPublic(try api.mutationPublic("/versions/\(other)/restore", body: ["workspaceId": workspace]))
                case .family, .otherFamily: _ = try await GroupsAPI(drive: api).group(heard == .family ? family : other)
                }
            }
            world.server.heldRelease.signal()
            if heard.closes(drive) {
                await #expect(throws: (any Error).self) { try await opening.value }
                #expect(world.plain.isEmpty)
            } else {
                #expect(try await opening.value)
            }
        }
    }

    /* When the other location hears its no, and what HushOS says to it after that. */
    enum Since: CaseIterable, Sendable { case nothing, afterTheLimit, overAfterTheLimit, good, goodToAnEarlierOne, goodToSomethingElse, page, empty }

    /*
     * Another location's vault hears that the drive's feed, or the family, is refused, in a word this version doesn't know, so nothing
     * of it goes on the disk; then there is no network. Fails if the copy opens before HushOS gives that vault a good answer to the
     * same question, asked later, or stays shut once it did. A no counts as well where the file's own limit was over by then; Files is
     * told of a session that is over, which it asks the person to sign in for.
     */
    @Test(arguments: Drive.allCases, Since.allCases) func aNoToAllStandsUntilItIsTakenBack(drive: Drive, since: Since) async throws {
        try await on(drive) { world in
            try await world.listed()
            let (api, workspace, family) = (world.elsewhere.api, world.family.personal, world.family.groupId)
            let route = drive == .own ? "/changes" : "/groups/\(family)"
            let ask: @Sendable () async -> Bool = {
                do {
                    if drive == .own { _ = try await api.changes(workspaceId: workspace, since: 0) } else { _ = try await GroupsAPI(drive: api).group(family) }
                    return true
                } catch { return false }
            }
            let everyRoute = { @Sendable in world.server.lock.withLock { world.server.everything = nil } }
            if since == .afterTheLimit || since == .overAfterTheLimit {
                let version = world.place.versionId
                world.server.lock.withLock { world.server.holds = { $0.url?.path.hasSuffix("/versions/\(version)/url") == true } }
                let heard = Mutex(false)
                await world.phone.vault.setBeforeChunk { _ in
                    world.answers(to: route, since == .afterTheLimit ? 403 : 401, World.said(since == .afterTheLimit ? "a-word-of-later" : "signed-out"))
                    #expect(await ask() == false)
                    heard.withLock { $0 = true }
                }
                await #expect { try await world.open(patience: .milliseconds(300)) } throws: {
                    if case DriveAPIError.notAuthenticated = $0 { return since == .overAfterTheLimit }
                    if case DriveAPIError.server = $0 { return since == .afterTheLimit }
                    return false
                }
                world.server.heldRelease.signal()
                #expect(heard.withLock { $0 }, "it wasn't the copy kept here that was being read")
                #expect(world.plain.isEmpty)
                return
            }
            if since == .goodToAnEarlierOne { world.server.lock.withLock { world.server.holds = { $0.url?.path.hasSuffix(route) == true } } }
            let earlier = since == .goodToAnEarlierOne ? Task { await ask() } : nil
            if earlier != nil { #expect(await world.server.arrived()) }
            world.answers(to: route, 403, World.said("a-word-of-later"))
            #expect(await ask() == false)
            everyRoute()
            switch since {
            case .nothing, .afterTheLimit, .overAfterTheLimit: break
            case .good: #expect(await ask())
            case .goodToAnEarlierOne:
                world.server.heldRelease.signal()
                #expect(await earlier?.value == true)
            case .goodToSomethingElse:
                if drive == .own {
                    world.answers(to: "/workspace", 200, Data(#"{"workspaceId":"\#(workspace)","changeSeq":1,"grant":null,"root":null}"#.utf8))
                    _ = try await api.workspace()
                } else {
                    world.answers(to: "/groups", 200, Data(#"{"groups":[]}"#.utf8))
                    _ = try await GroupsAPI(drive: api).listGroups()
                }
            case .page, .empty:
                world.answers(to: route, 200, since == .page ? World.said("page") : [String: String]())
                #expect(await ask() == false)
            }
            world.offline()
            if since == .good {
                #expect(try await world.opens())
            } else {
                await #expect(throws: (any Error).self) { try await world.open() }
                #expect(world.plain.isEmpty)
            }
        }
    }

    /*
     * Each read that all files of a drive wait for, asked as the app asks it, with one field of the answer missing, null or a word. Fails if
     * an answer that the read itself takes for none ends a no, or if one that it takes as good doesn't.
     */
    @Test(arguments: ["workspace", "changes", "feed", "spaces", "groups", "family", "rosters", "identities"]) func onlyAnAnswerThatCouldBeReadEndsANo(route: String) async throws {
        try await on(.family) { world in
            let (api, workspace, family) = (world.elsewhere.api, world.family.personal, world.family.groupId)
            let groups = GroupsAPI(drive: api)
            let whose: Set<StandingNoes.Whose> = [.own, .families, .of(id: workspace), .of(id: family)]
            let whole: String = switch route {
            case "workspace": #"{"workspaceId":"\#(workspace)","changeSeq":1,"grant":null,"root":null}"#
            case "changes", "feed": #"{"changes":[],"resync":false,"nextCursor":5,"hasMore":false}"#
            case "family": #"{"members":[],"seats":null,"due":null,"head":null}"#
            case "rosters": #"{"rosters":[],"successions":[],"firstKeys":{"ed25519PublicKey":"","mlDsaPublicKey":""},"signerKeys":{},"head":null,"next":null}"#
            default: #"{"\#(route)":[]}"#
            }
            let ask: () async -> Bool = {
                do {
                    switch route {
                    case "workspace": _ = try await api.workspace()
                    case "changes": _ = try await api.changes(workspaceId: workspace, since: 0)
                    // Which the core reads: as this app's own reader takes it.
                    case "feed": _ = try JSONDecoder().decode(ChangeFeed.self, from: Data(try await api.changesBody(workspaceId: workspace, since: 0, limit: 100).utf8))
                    case "spaces": _ = try await groups.spaces()
                    case "groups": _ = try await groups.listGroups()
                    case "family": _ = try await groups.group(family)
                    case "rosters": _ = try await groups.rosters(family, after: 0)
                    default: _ = try await groups.identities(family, after: nil)
                    }
                    return true
                } catch { return false }
            }
            let path = route == "family" ? "/groups/\(family)" : route == "feed" ? "/changes" : "/\(route)"
            let fields = try #require(try JSONSerialization.jsonObject(with: Data(whole.utf8)) as? [String: Any])
            var (read, unread) = (0, 0)
            var answers: [(what: String, body: [String: Any])] = [("whole", fields)]
            for field in fields.keys.sorted() {
                for (what, now) in [("missing", nil), ("null", NSNull()), ("a word", "unavailable")] as [(String, Any?)] {
                    var answer = fields
                    answer[field] = now
                    answers.append(("\(field) \(what)", answer))
                }
            }
            for (what, answer) in answers {
                world.answers(to: path, 403, World.said("a-word-of-later"))
                #expect(await ask() == false)
                #expect(api.standingNo(for: whose) != nil)
                world.answers(to: path, 200, try JSONSerialization.data(withJSONObject: answer))
                let good = await ask()
                if good { read += 1 } else { unread += 1 }
                #expect((api.standingNo(for: whose) == nil) == good, "\(route), \(what)")
            }
            #expect(read > 0 && unread > 0)
        }
    }

    /*
     * How a 401 is heard while a file's address is asked for, and what follows. By the other location, unless it is `itsOwn` or a request
     * of the account's. `stalled`, and those two: the body doesn't come. `unwritten` and after it: the disk is full.
     */
    enum After401: CaseIterable, Sendable {
        case written, liftedElsewhere, stalled, itsOwn, ofTheAccount
        case unwritten, checked, checkedBefore, goodAnswer, served, refusedSince

        var stalls: Bool { [.stalled, .itsOwn, .ofTheAccount].contains(self) }
        var isWritten: Bool { stalls || [.written, .liftedElsewhere].contains(self) }
        var opens: Bool { [.liftedElsewhere, .checked, .goodAnswer].contains(self) }
    }

    /*
     * The file's own request gets no answer. Fails if Files is told that HushOS can't be reached, and doesn't offer to sign in; if the copy
     * opens because the 401 couldn't be written down, or was waited for to its end; or if it stays shut once the session's own check here,
     * the app's, or a good answer, said that the session stands. A check asked before the 401 came doesn't say that, nor does the version's
     * being served. `refusedSince`: the drive, or the family, is refused after it, which Files isn't told instead.
     */
    @Test(arguments: Drive.allCases, After401.allCases) func a401AsksForTheSignIn(drive: Drive, after: After401) async throws {
        try await on(drive) { world in
            let (api, session, person) = (world.elsewhere.api, world.elsewhere.api.session, world.family.member.userId)
            // A folder can't be made in a file.
            let (full, sessions) = (world.base.appendingPathComponent("full"), world.base.appendingPathComponent("sessions"))
            try Data().write(to: full)
            try await SessionVerdicts.$home.withValue(after.isWritten ? sessions : full.appendingPathComponent("sessions")) {
                try await world.listed()
                let (url, workspace) = ("/versions/\(world.place.versionId)/url", world.family.personal)
                let isOver: @Sendable () async -> Void = {
                    world.answers(to: "/changes", 401, World.said("signed-out"))
                    await #expect(throws: DriveAPIError.self) { _ = try await api.changes(workspaceId: workspace, since: 0) }
                }
                let isGood: @Sendable (_ meanwhile: Bool) async throws -> Void = { meanwhile in
                    world.answers(to: "/auth/session", 200, ["user": ["id": person, "name": "Maya", "email": "maya@example.com"]])
                    if meanwhile { world.server.lock.withLock { world.server.holds = { $0.url?.path.hasSuffix("/auth/session") == true } } }
                    async let check = Auth.checkSession(session)
                    if meanwhile {
                        #expect(await world.server.arrived())
                        let said = world.server.lock.withLock { world.server.everything }
                        await isOver()
                        world.server.lock.withLock { world.server.everything = said }
                        world.server.heldRelease.signal()
                    }
                    guard case .signedIn = try await check else { Issue.record("not signed in"); return }
                }
                // The fake server holds one request at a time.
                let held = after != .checkedBefore && after != .itsOwn
                if held {
                    world.server.lock.withLock { world.server.holds = { $0.url?.path.hasSuffix(url) == true } }
                } else if after == .itsOwn {
                    world.server.lock.withLock { world.server.breaksOff = { $0.url?.path.hasSuffix(url) == true ? 401 : nil } }
                } else {
                    try await isGood(true)
                    world.offline()
                }
                let opening = Task { try await world.opens(patience: after == .itsOwn ? .milliseconds(500) : .seconds(10)) }
                if held {
                    #expect(await world.server.arrived())
                    if after.stalls {
                        let route = after == .stalled ? "/changes" : "/api/account"
                        world.server.lock.withLock { world.server.breaksOff = { $0.url?.path.hasSuffix(route) == true ? 401 : nil } }
                        let asking = Task { if after == .stalled { _ = try await api.changes(workspaceId: workspace, since: 0) } else { _ = try await Auth.request(route, as: session) } }
                        for _ in 1 ... 20 where !SessionVerdicts.isOut(session) { try await Task.sleep(for: .milliseconds(100)) }
                        world.offline()
                        world.server.heldRelease.signal()
                        await #expect { try await opening.value } throws: { if case DriveAPIError.notAuthenticated(session: session.tag) = $0 { true } else { false } }
                        await #expect(throws: (any Error).self) { try await asking.value }
                        #expect(world.plain.isEmpty)
                        return
                    }
                    await isOver()
                    #expect(SessionVerdicts.isOut(session) == after.isWritten)
                }
                switch after {
                case .written, .unwritten, .checkedBefore, .stalled, .itsOwn, .ofTheAccount: break
                case .liftedElsewhere: try FileManager.default.removeItem(at: sessions)
                case .checked: try await isGood(false)
                case .goodAnswer:
                    world.server.lock.withLock { world.server.everything = nil }
                    _ = try await api.changes(workspaceId: workspace, since: 0)
                case .served:
                    // Another request's 426 is looked into.
                    let look = Mutex(0)
                    world.server.lock.withLock {
                        world.server.everything = { _, path in
                            if path.hasSuffix("/workspace") { look.withLock { $0 += 1 }; return (401, ["message": "No.", "code": "signed-out"]) }
                            return path.hasSuffix("/restore") ? (426, ["message": "No.", "code": "unsupported"]) : nil
                        }
                    }
                    await #expect(throws: DriveAPIError.self) { _ = try await api.performDataPublic(try api.mutationPublic("/versions/\(UUID().uuidString)/restore", body: ["workspaceId": workspace])) }
                    #expect(look.withLock { $0 } == 1)
                case .refusedSince:
                    let family = world.family.groupId
                    world.answers(to: drive == .own ? "/changes" : "/groups/\(family)", 403, World.said("a-word-of-later"))
                    await #expect(throws: (any Error).self) {
                        if drive == .own { _ = try await api.changes(workspaceId: workspace, since: 0) } else { _ = try await GroupsAPI(drive: api).group(family) }
                    }
                }
                if held {
                    world.offline()
                    world.server.heldRelease.signal()
                }
                if after.opens {
                    #expect(try await opening.value)
                } else {
                    await #expect { try await opening.value } throws: { if case DriveAPIError.notAuthenticated(session: session.tag) = $0 { true } else { false } }
                    #expect(world.plain.isEmpty)
                }
            }
        }
    }

    /*
     * What was heard of sessions is on the disk and can't be read, and there is no network. Fails if the copy opens, for a 401 may be
     * among it, or if it stays shut once it can be read, or where nothing was heard yet.
     */
    @Test(arguments: Drive.allCases) func verdictsThatCannotBeReadKeepTheCopyShut(drive: Drive) async throws {
        try await on(drive) { world in
            let sessions = world.base.appendingPathComponent("sessions")
            try await SessionVerdicts.$home.withValue(sessions) {
                world.offline()
                #expect(try await world.opens())
                func may(_ permissions: Int) throws { try FileManager.default.setAttributes([.posixPermissions: permissions], ofItemAtPath: sessions.path) }
                try FileManager.default.createDirectory(at: sessions, withIntermediateDirectories: true)
                try may(0o300)
                defer { try? may(0o700) }
                await #expect { try await world.open() } throws: { if case DriveAPIError.notAuthenticated = $0 { true } else { false } }
                try may(0o700)
                #expect(try await world.opens())
            }
        }
    }

    /*
     * Another device replaces the file, moves it or trashes it after Files found it and before its address is asked for. The server gives
     * the address all the same, with the file as it is by then. Fails if the version found is opened as the file, there or from the copy.
     */
    @Test(arguments: Drive.allCases, ["replaced", "moved", "trashed"]) func theAddressSaysWhatTheFileIsByNow(drive: Drive, what: String) async throws {
        try await on(drive) { world in
            try await world.listed()
            let next = try Sealed(world.file.node, key: world.key, mark: 9)
            let now: NodeView = switch what {
            case "replaced": next.node
            case "moved": try world.moved()
            default: world.file.node.with(trashedAt: "2026-12-01T00:00:00.000Z")
            }
            world.server.lock.withLock {
                world.server.onVersionURL = {
                    world.server.put(now)
                    world.server.lock.withLock { world.server.objects[next.node.currentVersion!.id] = next.object }
                }
            }
            if what == "trashed" {
                await #expect { try await world.open() } throws: { if case DriveAPIError.trashed = $0 { true } else { false } }
                #expect(world.plain.isEmpty)
            } else {
                let copy = try await world.open()
                #expect(try Data(contentsOf: copy.file) == (what == "replaced" ? next.bytes : world.file.bytes))
                #expect(copy.item.node.currentVersion?.id == now.currentVersion?.id && copy.item.node.parentId == now.parentId)
                #expect(world.stored == (what == "replaced" ? 1 : 0))
            }
        }
    }

    /*
     * The same, and the folder the file is in by then is gone, in the trash, or refused with the session. Fails if Files is told that the
     * file is gone, which it would take away, if the copy opens as if nobody had answered, or if it isn't told to ask for the sign-in.
     */
    @Test(arguments: Drive.allCases, ["not-found", "trashed", "signed-out"]) func aFolderThatIsGoneSaysNothingOfTheFile(drive: Drive, code: String) async throws {
        try await on(drive) { world in
            try await world.listed()
            let moved = try world.moved()
            world.server.lock.withLock { world.server.onVersionURL = { world.server.put(moved) } }
            world.answers(to: "/children", ["not-found": 404, "trashed": 409][code] ?? 401, World.said(code))
            await #expect { try await world.open() } throws: {
                if case DriveAPIError.notAuthenticated = $0 { return code == "signed-out" }
                if case DriveAPIError.server(DriveAPIError.own, _) = $0 { return code != "signed-out" }
                return false
            }
            #expect(world.plain.isEmpty)
        }
    }

    /*
     * What the address says of the file: nothing (an older server), something that can't be read, or another item. Fails if the version
     * found is opened where that isn't known to be the file's, or if an older server's isn't.
     */
    @Test(arguments: Drive.allCases, ["absent", "unreadable", "null", "another"]) func whatIsSaidOfTheFileHasToBeRead(drive: Drive, what: String) async throws {
        try await on(drive) { world in
            try await world.listed()
            var node = try #require(try JSONSerialization.jsonObject(with: JSONEncoder().encode(world.file.node.with(trashedAt: "2026-12-01T00:00:00.000Z"))) as? [String: Any])
            node[what == "another" ? "id" : "metadataVersion"] = what == "another" ? UUID().uuidString.lowercased() : "a word"
            if what == "another" { node["trashedAt"] = NSNull() }
            var answer: [String: Any] = ["url": "https://store.test/\(world.place.versionId)"]
            if what != "absent" { answer["node"] = what == "null" ? NSNull() : node }
            world.addressAnswers(200, try JSONSerialization.data(withJSONObject: answer))
            if what == "absent" {
                #expect(try await world.opens())
            } else {
                await #expect { try await world.open() } throws: { if case DriveAPIError.server(DriveAPIError.own, _) = $0 { true } else { false } }
                #expect(world.plain.isEmpty)
            }
        }
    }

    /* A link's visitor is told less of the file (`visitorNode`). Fails if it isn't read, or if one that can't be read takes the address along. */
    @Test func aVisitorsAnswerIsRead() async throws {
        try await on(.own) { world in
            var node = try #require(try JSONSerialization.jsonObject(with: JSONEncoder().encode(world.file.node)) as? [String: Any])
            for field in node.keys where field.hasPrefix("metadata") && !["metadataVersion", "metadataEnvelope"].contains(field) { node[field] = nil }
            var version = try #require(node["currentVersion"] as? [String: Any])
            for field in ["signer", "signature", "rekey"] { version[field] = nil }
            node["currentVersion"] = version
            func read() throws -> VersionURL { try JSONDecoder().decode(VersionURL.self, from: JSONSerialization.data(withJSONObject: ["url": "https://store.test/1", "node": node])) }
            #expect(try read().node?.currentVersion?.id == world.place.versionId)
            node["keyEpoch"] = "a word"
            #expect(try read().url == "https://store.test/1")
        }
    }

    /*
     * Two earlier versions are given back, and each is told that it needs a newer app. The first time nobody says whether the app is too old,
     * the second time HushOS serves it. Fails if the files stay shut for the first, or if a 426 heard after HushOS was asked goes too.
     */
    @Test(arguments: [false, true]) func aServedVersionEndsEach426HeardByThen(another: Bool) async throws {
        try await on(.own) { world in
            try await world.listed()
            let (api, workspace) = (world.elsewhere.api, world.family.personal)
            let served = Mutex(false)
            world.server.lock.withLock {
                world.server.everything = { _, path in
                    if path.hasSuffix("/workspace") { return served.withLock { $0 } ? (401, ["message": "No.", "code": "signed-out"]) : (0, [:]) }
                    return path.hasSuffix("/restore") ? (426, ["message": "No.", "code": "unsupported"]) : nil
                }
            }
            let restore: @Sendable () async -> Void = {
                await #expect(throws: DriveAPIError.self) {
                    _ = try await api.performDataPublic(try api.mutationPublic("/versions/\(UUID().uuidString)/restore", body: ["workspaceId": workspace]))
                }
            }
            await restore()
            #expect(api.standingNo(for: []) != nil)
            served.withLock { $0 = true }
            if another { world.server.lock.withLock { world.server.holds = { $0.url?.path.hasSuffix("/workspace") == true } } }
            let second = Task { await restore() }
            if another {
                #expect(await world.server.arrived())
                served.withLock { $0 = false }
                await restore()
                served.withLock { $0 = true }
                world.server.heldRelease.signal()
            }
            await second.value
            world.offline()
            if another {
                await #expect(throws: (any Error).self) { try await world.open() }
                #expect(world.plain.isEmpty)
            } else {
                #expect(try await world.opens())
            }
        }
    }

    /*
     * A no is its session's. Fails if the same account, signed in anew, or another one is refused for it, if the session it was said to
     * isn't, or if a 401 that is on the disk is kept here too, where the app can't lift it.
     */
    @Test func aNoGoesWithItsSession() async throws {
        let origin = "https://\(UUID().uuidString).test"
        func session(_ token: String, _ user: String) -> StandingNoes { .of(SharedKeychain.Session(origin: origin, token: token, userId: user)) }
        let feed = URLRequest(url: try #require(URL(string: origin + "/api/drive/workspaces/DRIVE/changes")))
        session("t", "u").heard(404, Data(#"{"message":"No.","code":"not-found"}"#.utf8), to: feed)
        #expect(session("t", "u").no(for: [.of(id: "DRIVE")]) != nil)
        session("out", "u").heard(401, Data(#"{"message":"No.","code":"signed-out"}"#.utf8), to: feed)
        #expect(session("out", "u").no(for: [.of(id: "drive")]) == nil)
        #expect(session("new", "u").no(for: [.of(id: "drive")]) == nil)
        #expect(session("t", "other").no(for: [.of(id: "drive")]) == nil)
    }

    /*
     * Files asks what changed, and the server says that the drive itself is gone. Fails if its rows stay on the disk: an extension
     * started afresh, with no network, would open what is kept of it.
     */
    @Test(arguments: ["/changes", "/workspace"]) func aDriveRefusedToFilesIsGoneForTheNextStart(route: String) async throws {
        try await on(.own) { world in
            let mirror = try #require(Mirror(url: world.mirrorFile))
            try #require(mirror.chain(world.workspace, world.file.node.id) != nil)
            if route == "/workspace" { await world.phone.vault.adoptAsSaved() }
            world.answers(to: route, 404, World.said("not-found"))
            await #expect(throws: (any Error).self) { _ = try await world.phone.vault.changes(since: 0) }
            #expect(mirror.chain(world.workspace, world.file.node.id) == nil)
        }
    }

    /* The file is moved, or replaced, each time its address is asked for. Fails if Files is held up by it, or is given a version that isn't the file's any more. */
    @Test(arguments: Drive.allCases, ["replaced", "moved"]) func aFileThatGoesOnChangingIsLookedUpOnce(drive: Drive, what: String) async throws {
        try await on(drive) { world in
            try await world.listed()
            let (first, moved) = (world.file.node, try world.moved()), asked = Mutex<UInt8>(0)
            let versions = try (1 ... 9).map { try Sealed(first, key: world.key, mark: UInt8($0)).node }
            world.server.lock.withLock {
                world.server.everything = { _, path in
                    guard path.hasSuffix("/url") else { return nil }
                    let time = asked.withLock { $0 += 1; return $0 }
                    world.server.put(what == "moved" ? (time % 2 == 1 ? moved : first) : versions[min(Int(time), 9) - 1])
                    return nil
                }
            }
            if what == "moved" { #expect(try await world.opens()) } else { await #expect(throws: (any Error).self) { try await world.open() } }
            #expect(asked.withLock { $0 } == 2)
            #expect(world.plain == (what == "moved" ? ["content"] : []))
        }
    }

    // MARK: What the extension heard

    /*
     * The file isn't in its folder any more, and the folder's list, which says so, is a good answer without a word of it; then there is no
     * network. Fails if an extension started afresh opens it, or if one that was only moved stays shut once the app has read where it is.
     */
    @Test(arguments: Drive.allCases, ["trashed", "moved"]) func aFileMissingFromItsFolderIsNotOpened(drive: Drive, what: String) async throws {
        try await on(drive, synced: false) { world in
            // The fake server counts each item's changes by themselves.
            let file = world.file.node, seq = file.changeSeq ?? 0
            try world.synced(cursor: UInt64(seq))
            await world.phone.vault.rememberParent(file.id, parent: world.folder.id)
            let now = what == "trashed" ? file.with(trashedAt: "2026-12-01T00:00:00.000Z") : file.with(parentId: world.top.id)
            try #require(now.changeSeq ?? 0 > seq)
            world.server.put(now)
            world.phone.vault.hear()
            let mirror = try #require(Mirror(url: world.mirrorFile))
            try #require(mirror.chain(world.workspace, file.id) != nil)
            // Asked by nobody, the folder's list tells of nothing missing; whoever looks for the file hears it.
            await #expect(throws: (any Error).self) { try await world.open() }
            #expect(world.server.count("/api/drive/workspaces/\(world.workspace)/changes") == 0, "heard by the feed")
            #expect(mirror.chain(world.workspace, file.id) == nil)
            world.offline()
            await #expect(throws: (any Error).self) { try await world.open() }
            #expect(world.plain.isEmpty)
            guard what == "moved" else { return }
            try world.synced([world.top, world.folder, now], cursor: UInt64(now.changeSeq!))
            mirror.settle(world.workspace, mirror.refused(world.workspace), gate: world.gate)
            #expect(mirror.chain(world.workspace, file.id) != nil)
        }
    }

    /* The app has the file where it was moved to, and Files still looks for it in the folder before. Fails if that shuts it. */
    @Test(arguments: Drive.allCases) func aFileLookedForInTheWrongPlaceIsNotGone(drive: Drive) async throws {
        try await on(drive, synced: false) { world in
            let now = world.file.node.with(parentId: world.top.id)
            world.server.put(now)
            try world.synced([world.top, world.folder, now])
            await world.phone.vault.rememberParent(now.id, parent: world.folder.id)
            world.phone.vault.hear()
            await #expect(throws: (any Error).self) { try await world.open() }
            #expect(world.server.count("/api/drive/nodes/\(world.folder.id)/children") == 1)
            #expect(try #require(Mirror(url: world.mirrorFile)).chain(world.workspace, now.id) != nil)
        }
    }

    /* After a no Files looks where the file is by now, and the feed, which would say it, doesn't come. Fails if what the folder's list said is lost. */
    @Test func aFileMissingAsFilesLooksAgainIsNotOpened() async throws {
        try await on(.own, synced: false) { world in
            let (vault, file) = (world.phone.vault, world.file.node)
            try world.synced(cursor: UInt64(file.changeSeq!))
            try await world.listed()
            world.server.put(file.with(trashedAt: "2026-12-01T00:00:00.000Z"))
            vault.hear()
            world.answers(to: "/changes", 0, World.said(""))
            _ = await vault.verdict(of: DriveAPIError.notFound("This item no longer exists."), on: file.id)
            #expect(world.server.count("/api/drive/nodes/\(world.folder.id)/children") > 0)
            #expect(try #require(Mirror(url: world.mirrorFile)).chain(world.workspace, file.id) == nil)
        }
    }

    /*
     * A folder is refused for the one above it, which went to the trash, and the server goes on giving its row, as it was, and the
     * file's address; then there is no network. Fails if either is taken for the folder's being there again.
     */
    @Test(arguments: Drive.allCases) func noAnswerToFilesEndsARefusal(drive: Drive) async throws {
        try await on(drive) { world in
            world.phone.vault.hear()
            let (api, mirror) = (world.phone.vault.api, try #require(Mirror(url: world.mirrorFile)))
            world.answers(to: "/nodes/\(world.folder.id)/children", 409, World.said("trashed"))
            await #expect(throws: (any Error).self) { try await world.list(world.folder) }
            #expect(mirror.chain(world.workspace, world.file.node.id) == nil)
            world.server.lock.withLock { world.server.everything = nil }
            let feed = try await api.changes(workspaceId: world.workspace, since: 0)
            #expect(feed.changes.contains { $0.node?.id == world.folder.id })
            _ = try await api.versionURL(world.place.versionId, workspaceId: world.workspace)
            #expect(mirror.chain(world.workspace, world.file.node.id) == nil)
            world.offline()
            await #expect(throws: (any Error).self) { try await world.open() }
            #expect(world.plain.isEmpty)
        }
    }

    /*
     * The feed names a file in its folder, as the app has it, and by the time that is listed it isn't there. Files asks the feed again;
     * there is no network by then. Fails if what the list said is lost.
     */
    @Test(arguments: Drive.allCases) func aFileMissingWhereTheFeedSaysIsNotOpened(drive: Drive) async throws {
        try await on(drive, synced: false) { world in
            let (vault, file) = (world.phone.vault, world.file.node), seq = file.changeSeq!
            try await world.listed()
            try world.synced(cursor: UInt64(seq))
            world.server.put(file.with(trashedAt: "2026-12-01T00:00:00.000Z"))
            vault.hear()
            let feed = ChangeFeed(changes: [NodeChange(kind: "node", changeSeq: seq, node: file, nodeId: nil, parentId: nil)], resync: false, nextCursor: seq, hasMore: false)
            world.answers(to: "/changes", 200, try JSONEncoder().encode(feed))
            await #expect(throws: (any Error).self) {
                _ = drive == .own ? try await vault.changes(since: 0) : try await vault.familyChanges(in: world.workspace, since: 0)
            }
            #expect(try #require(Mirror(url: world.mirrorFile)).chain(world.workspace, file.id) == nil)
            world.offline()
            await #expect(throws: (any Error).self) { try await world.open() }
            #expect(world.plain.isEmpty)
        }
    }

    /* A rename is refused with the row as it is by now, a newer version of the file, and nobody answers after that. Fails if the kept one is opened for it. */
    @Test func aRefusalThatCarriesARowIsHeard() async throws {
        try await on(.own) { world in
            try await world.listed()
            world.phone.vault.hear()
            var later = try Sealed(world.file.node, key: world.key, mark: 9).node
            while (later.changeSeq ?? 0) <= 50 { later = later.with() }
            let row = try JSONEncoder().encode(later)
            let refused = Mutex(false)
            world.server.lock.withLock {
                world.server.everything = { _, path in
                    guard path.hasSuffix("/metadata") else { return refused.withLock { $0 } ? (0, ["message": "No."]) : nil }
                    refused.withLock { $0 = true }
                    return (409, ["message": "No.", "code": "stale", "data": ["node": (try? JSONSerialization.jsonObject(with: row)) ?? [:]]])
                }
            }
            let (vault, file) = (world.phone.vault, world.file.node.id)
            await #expect(throws: (any Error).self) { try await vault.placeFromDisk(file, in: nil, name: "Other.txt") }
            #expect(refused.withLock { $0 })
            #expect(try #require(Mirror(url: world.mirrorFile)).chain(world.workspace, file) == nil)
        }
    }

    /*
     * Another process holds the mirror as Files is about to be shown a newer row. Fails if Files is given what a later start wouldn't
     * know of, or if this process then opens the version it has heard is not the last. A phone that keeps nothing shows the folder.
     */
    @Test(arguments: Drive.allCases, [true, false]) func whatCannotBeNotedIsNotGiven(drive: Drive, kept: Bool) async throws {
        try await on(drive, kept: kept) { world in
            var later = try Sealed(world.file.node, key: world.key, mark: 9).node
            while (later.changeSeq ?? 0) <= 50 { later = later.with() }
            try await world.list(world.top)
            world.server.put(later)
            world.phone.vault.hear()
            let app = try #require(Mirror(url: world.mirrorFile))
            try #require(app.exec("BEGIN IMMEDIATE"))
            guard kept else {
                #expect(try await world.list(world.folder) == 1)
                app.exec("ROLLBACK")
                return
            }
            await #expect(throws: DriveAPIError.self) { try await world.list(world.folder) }
            world.offline()
            await #expect(throws: (any Error).self) { try await world.open() }
            app.exec("ROLLBACK")
            // Noted as soon as it can be: a fresh start knows it too.
            await #expect(throws: (any Error).self) { try await world.open() }
            #expect(app.chain(world.workspace, world.file.node.id) == nil)
            #expect(world.plain.isEmpty)
        }
    }

    /*
     * A cold start finds a family's file by its feed, which says a newer version of it, and then nobody answers any more. Fails if the
     * version kept is given for it.
     */
    @Test func theFeedThatFindsAFileIsHeard() async throws {
        try await on(.family) { world in
            var later = try Sealed(world.file.node, key: world.key, mark: 9).node
            while (later.changeSeq ?? 0) <= 50 { later = later.with() }
            world.server.put(later)
            world.phone.vault.hear()
            world.answers(to: "/children", 503, World.said(""))
            await #expect(throws: (any Error).self) { try await world.open() }
            #expect(world.server.count("/api/drive/workspaces/\(world.workspace)/changes") > 0, "not found by the feed")
            #expect(world.plain.isEmpty)
        }
    }

    /*
     * What Files itself does to the file, or to the folder it is in, is the server's from then on, and the app's rows are from before.
     * Fails if an extension started afresh without a network opens it as it was.
     */
    @Test(arguments: ["trashed", "folder trashed", "renamed", "moved"]) func whatFilesChangedIsNotOpenedAsItWas(what: String) async throws {
        try await on(.own, synced: false) { world in
            try await world.listed()
            // The fake server counts each item's changes by themselves.
            try world.synced(cursor: UInt64((what == "folder trashed" ? world.folder : world.file.node).changeSeq!))
            world.phone.vault.hear()
            let (vault, file) = (world.phone.vault, world.file.node.id)
            switch what {
            case "trashed": try await vault.trashFromDisk(file, withContents: true)
            case "folder trashed": try await vault.trashFromDisk(world.folder.id, withContents: true)
            case "renamed": #expect(try await vault.placeFromDisk(file, in: nil, name: "Other.txt")?.name == "Other.txt")
            default: #expect(try await vault.placeFromDisk(file, in: world.top.id, name: nil)?.node.parentId == world.top.id)
            }
            #expect(try #require(Mirror(url: world.mirrorFile)).chain(world.workspace, file) == nil)
        }
    }

    /*
     * The app has the file's second version and keeps it; the extension still held the first, whose address the server has no more.
     * Fails if that shuts the second one offline.
     */
    @Test(arguments: Drive.allCases) func aRefusedVersionShutsNoOther(drive: Drive) async throws {
        try await on(drive, synced: false) { world in
            try await world.listed()
            let next = try Sealed(world.file.node, key: world.key, mark: 9)
            try world.keep(next)
            try world.synced([world.top, world.folder, next.node])
            world.phone.vault.hear()
            world.addressAnswers(404, World.said("not-found"))
            await #expect(throws: (any Error).self) { try await world.open() }
            world.offline()
            world.file = next
            #expect(try await world.opens())
        }
    }

    /*
     * The server refused the folder for a while, and nothing in the drive has changed when the app next reads its feed to the end.
     * Fails if the kept file stays shut until something does, or if a refusal that came meanwhile is taken for settled.
     */
    @Test(arguments: Drive.allCases) func aRefusalIsOverOnceTheAppHasAskedAgain(drive: Drive) async throws {
        try await on(drive) { world in
            world.phone.vault.hear()
            let folder = "/nodes/\(world.folder.id)/children"
            world.answers(to: folder, 404, World.said("not-found"))
            await #expect(throws: (any Error).self) { try await world.list(world.folder) }
            let mirror = try #require(Mirror(url: world.mirrorFile))
            #expect(mirror.chain(world.workspace, world.file.node.id) == nil)
            let before = mirror.refused(world.workspace)
            await #expect(throws: (any Error).self) { try await world.list(world.folder) }
            mirror.settle(world.workspace, before, gate: world.gate)
            #expect(mirror.chain(world.workspace, world.file.node.id) == nil, "refused again since")
            world.server.lock.withLock { world.server.everything = nil }
            if drive == .own { _ = try await world.phone.vault.buildCatalogue() } else { _ = await world.phone.vault.indexFamilyAreas([world.workspace]) }
            #expect(mirror.chain(world.workspace, world.file.node.id) != nil)
        }
    }

    // MARK: What this phone last knew

    /*
     * The app's own sync filled what this phone knows, and the extension is a process that has the account's key and nothing else.
     * Fails if a cold start opens no kept file offline, or goes on opening one whose folder the app has since found in the trash.
     */
    @Test func anExtensionThatJustStartedGoesByWhatTheAppSynced() async throws {
        let feeds = CatalogueFeedTests()
        let drive = try await feeds.openable()
        let (feed, server) = (drive.feed, drive.feed.drive)
        let file = try Sealed(try #require(server.nodes[server.f]), key: try #require(server.currentKey(server.f)))
        server.nodes[server.f] = file.node
        feed.show(server.f, at: 9)
        Auth.testSession = server.session
        let base = FileManager.default.temporaryDirectory.appendingPathComponent("files-kept-\(UUID().uuidString)", isDirectory: true)
        defer { Auth.testSession = nil; try? FileManager.default.removeItem(at: base) }
        func offline(_ on: Bool) {
            server.intercept = { method, parts, _ in
                if on { return (503, ["message": "busy"]) }
                return method == "GET" && parts.last == "workspace" ? (200, try JSONSerialization.jsonObject(with: JSONEncoder().encode(drive.current))) : nil
            }
            feed.refusal = on ? 503 : nil
        }
        offline(false)
        #expect(try await feeds.launched(drive).buildCatalogue())
        try await Offline.$home.withValue(base) {
            let (store, version) = (KeptStore(userId: server.session.userId), try #require(file.node.currentVersion))
            let key = try store.makeKey(accountKey: drive.accountKey, served: try settingsKeyCreate(userId: server.session.userId, accountKey: drive.accountKey).envelope)
            let place = try #require(KeptPlace(workspace: server.workspace, node: server.f, version: version.id, family: nil))
            try file.object.write(to: try store.partial(place, file.content))
            _ = try store.place(CopyCard(content: file.content, name: "As it was called.txt", mime: nil, modified: nil, sealedHere: false, metadataVersion: nil), at: place, key,
                                RunControl(watchdogMillis: 30_000, clock: nil))
            let downloads = base.appendingPathComponent("downloads", isDirectory: true)
            // The server is there and has a newer version, which this phone doesn't know yet: the kept one isn't given for it.
            server.nodes[server.f] = try Sealed(file.node, key: try #require(server.currentKey(server.f)), mark: 9).node
            let newer = try? await feeds.launched(drive).contentsForFiles(server.f, in: downloads, allowed: {})
            #expect(try newer.map { try Data(contentsOf: $0.file) } != file.bytes)
            server.nodes[server.f] = file.node

            offline(true)
            let copy = try await feeds.launched(drive).contentsForFiles(server.f, in: downloads, allowed: {})
            #expect(try Data(contentsOf: copy.file) == file.bytes)
            // Its own row names it, under the drive's key: the card is for a family's.
            #expect(try copy.rootId == server.root && copy.item.name == server.record(server.f))

            offline(false)
            feed.trash(server.a, at: 10)
            #expect(try await feeds.launched(drive).buildCatalogue())
            offline(true)
            await #expect(throws: (any Error).self) { try await feeds.launched(drive).contentsForFiles(server.f, in: downloads, allowed: {}) }
        }
    }

    /* Offline the phone goes by the drive as it last had it. Any doubt about that is as if nothing were kept. */
    @Test(arguments: Drive.allCases, ["trashed above", "trashed", "not through", "from scratch", "no rows", "no folder", "elsewhere", "deleted here"])
    func offlineAnyDoubtClosesIt(drive: Drive, doubt: String) async throws {
        // A family's rows are what an accepted check read, whose top the check itself opens.
        if drive == .family, doubt == "elsewhere" { return }
        try await on(drive, synced: false) { world in
            let (top, folder, file) = (world.top, world.folder, world.file.node)
            switch doubt {
            case "trashed above": try world.synced([top, folder.with(trashedAt: "2026-12-01T00:00:00.000Z"), file])
            case "trashed": try world.synced([top, folder, file.with(trashedAt: "2026-12-01T00:00:00.000Z")])
            case "not through": try world.synced(whole: false)
            case "from scratch": try world.synced(filling: 12)
            case "no folder": try world.synced([top, file])
            // Its way up ends in a folder that is nobody's top.
            case "elsewhere": try world.synced([folder.with(parentId: .some(nil)), file])
            // In Files, just now: the app's rows don't say so yet.
            case "deleted here":
                try world.synced()
                await world.phone.vault.remove(folder.ref)
            default: break
            }
            world.offline()
            await #expect(throws: (any Error).self) { try await world.open() }
            #expect(world.plain.isEmpty)
        }
    }

    /*
     * The extension showed Files a newer row than the app has, in a listing, and is started afresh without a network. Files would
     * take the kept version for that row's and never ask again. Once the app's own sync is past it, there is no doubt left.
     */
    @Test(arguments: Drive.allCases) func aNewerRowFilesWasShownIsNotForgotten(drive: Drive) async throws {
        try await on(drive) { world in
            var later = world.folder
            while (later.changeSeq ?? 0) <= 50 { later = later.with() }
            world.server.put(later)
            world.phone.vault.hear()
            _ = try await world.list(world.top)
            world.offline()
            await #expect(throws: (any Error).self) { try await world.open() }
            try world.synced([world.top, later, world.file.node], cursor: UInt64(later.changeSeq!))
            #expect(try await world.opens())
        }
    }

    /* The same while the extension that showed it goes on, whether or not it could be noted: what it holds is newer than the mirror's. */
    @Test(arguments: Drive.allCases) func aNewerRowHeldHereIsNotGoneBehind(drive: Drive) async throws {
        try await on(drive) { world in
            var later = try Sealed(world.file.node, key: world.key, mark: 9).node
            while (later.changeSeq ?? 0) <= 50 { later = later.with() }
            world.server.put(later)
            if drive == .own { for row in [world.top, world.folder, later] { try await world.phone.vault.open(row) } } else { try await world.listed() }
            world.offline()
            await #expect(throws: (any Error).self) { try await world.open() }
            #expect(world.plain.isEmpty)
        }
    }

    /* A family's rows count only as an accepted check of it read them, and its name only as the row has it. */
    @Test(arguments: ["unconfirmed", "renamed since", "an earlier app's card", "let go of", "let go of, not written", "refused, not written", "no folder of the location's"]) func aFamilysCopyNeedsMoreThanItsRow(doubt: String) async throws {
        try await on(.family, kept: false, synced: false) { world in
            try world.keep(card: doubt == "renamed since" ? .some(world.file.node.metadataVersion + 1) : doubt == "an earlier app's card" ? .some(nil) : nil)
            try world.synced(confirmed: doubt != "unconfirmed")
            if doubt == "no folder of the location's" { try #require(world.records.update { $0.records[world.family.groupId]?.workspaces = [] }) }
            if doubt == "let go of" { try #require(Mirror(url: world.mirrorFile)).letGo(of: [world.workspace], rows: false) }
            if doubt.hasSuffix("not written") { await world.phone.vault.owesLetGo(of: world.workspace, refused: doubt.hasPrefix("refused")) }
            world.offline()
            await #expect(throws: (any Error).self) { try await world.open() }
            #expect(world.plain.isEmpty)
        }
    }

    /* Signed out for good as the server last said, another account's leftovers, and one that is being removed. */
    @Test(arguments: Drive.allCases, ["out", "another account's", "owed"]) func offlineIsNoWayAroundASignOut(drive: Drive, how: String) async throws {
        try await on(drive, kept: how != "another account's") { world in
            let session = await world.phone.vault.session
            defer { SessionVerdicts.lift(SessionVerdicts.suspensions(session), session) }
            switch how {
            case "out": SessionVerdicts.suspend(session)
            case "owed":
                try FileManager.default.createDirectory(at: world.home.appendingPathComponent("local"), withIntermediateDirectories: true)
                try Data().write(to: world.home.appendingPathComponent(KeptOwed.name))
            default:
                let theirs = try randomBytes(length: 32), userId = UUID().uuidString.lowercased()
                let store = KeptStore(userId: userId)
                let key = try store.makeKey(accountKey: theirs, served: try settingsKeyCreate(userId: userId, accountKey: theirs).envelope)
                try world.file.object.write(to: try store.partial(world.place, world.file.content))
                _ = try store.place(CopyCard(content: world.file.content, name: "Kept.txt", mime: nil, modified: nil, sealedHere: false, metadataVersion: world.file.node.metadataVersion),
                                    at: world.place, key, RunControl(watchdogMillis: 30_000, clock: nil))
            }
            world.offline()
            await #expect(throws: (any Error).self) { try await world.open() }
            #expect(world.plain.isEmpty)
        }
    }

    // MARK: The last moment

    struct Locked: Error {}

    /*
     * After the last byte is written and before the file goes to Files: signed out, another account in, this process's session
     * ended here or by the server, App lock on, the copy removed, the family over. Fails if any of them is asked only at the start.
     */
    @Test(arguments: Drive.allCases, [
        ("signed out", true), ("signed out", false), ("another account", true), ("another account", false), ("session over", true), ("session over", false),
        ("ended by the server", true), ("ended by the server", false),
        // Online, a copy removed takes nothing from a file the server has just allowed.
        ("app lock", true), ("app lock", false), ("removed", false), ("trashed", false), ("family over", true), ("family over", false),
    ]) func nothingIsHandedOverAfterwards(drive: Drive, last: (what: String, online: Bool)) async throws {
        let (what, online) = last
        if drive == .own, what == "family over" { return }
        try await on(drive) { world in
            if online { try await world.listed() } else { world.offline() }
            let session = await world.phone.vault.session
            defer { SessionVerdicts.lift(SessionVerdicts.suspensions(session), session) }
            let lock = LockedSteps()
            let happens: @Sendable () -> Void = { [vault = world.phone.vault] in
                Offline.$home.withValue(world.home) {
                    switch what {
                    case "signed out": (Auth.testSession, world.shared.session) = (nil, nil)
                    case "another account":
                        let other = SharedKeychain.Session(origin: session.origin, token: "other", userId: UUID().uuidString.lowercased())
                        (Auth.testSession, world.shared.session) = (other, other)
                    case "session over": vault.close()
                    case "ended by the server": SessionVerdicts.suspend(session)
                    case "app lock": lock.add(1)
                    case "removed": world.unkeep()
                    case "trashed": try? world.synced([world.top, world.folder.with(trashedAt: "2026-12-01T00:00:00.000Z"), world.file.node])
                    default: _ = world.domains.letGo(world.family.groupId, owner: AccountOwner(session))
                    }
                }
            }
            // The mirror is another actor's to read, so a family's is read for the last time just before that.
            if drive == .family, what == "trashed" { await world.phone.vault.setBeforeChunk { _ in happens() } } else { await world.handedOver(happens) }
            await #expect(throws: (any Error).self) { try await world.open(allowed: { if !lock.all.isEmpty { throw Locked() } }) }
            #expect(!world.plain.contains("content"), "\(world.plain)")
            if !online { #expect(world.plain.isEmpty) }
            Auth.testSession = session
        }
    }
}
}

extension Vault {
    func dropKey(_ ref: NodeRef) { nodeKeys[ref] = nil }
    func owesLetGo(of workspace: String, refused: Bool) { if refused { refusalsOwed.insert(workspace) } else { rowsOwed.insert(workspace) } }
}
