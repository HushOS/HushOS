import Foundation
import HushOSCore
import os
import Testing
@testable import HushOSKit

/*
 * Keep on this phone for family folders (OfflineFamilies.swift, FamilyKeeps.swift), against the stub
 * server with the kept files in a folder of the test's own (`Offline.home`): what is kept from a family
 * goes with it and with nothing else, a copy on its way when it goes leaves nothing, and a folder's own
 * feed says what left. Chunks are fetched the way the background session does, into `chunk-N` files.
 */
extension OnFakeDrive {
    @Suite struct FamilyKeepTests {
        /* A family with Photos (Beach.jpg, Docs with Letter.txt in it), a phone that accepted it, and nothing kept. */
        private struct Kit {
            let family: FamilyFixture
            let server: FamilyServer
            let home: URL
            let letter: NodeView
            let letterBytes: Data

            var place: FamilyUpload.Family { .init(groupId: family.groupId, workspaceId: family.workspaceId) }
            var folder: URL { home.appendingPathComponent("offline/family/\(family.groupId)", isDirectory: true) }
            /*
             * Every kept file on the disk, readable ones by their name. A sealed one has none there: by the name its entry gives it,
             * and one no entry is of, or an unfinished one, by where it is.
             */
            var files: [String] { Offline.$home.withValue(home) { readable + sealed }.sorted() }
            private var readable: [String] { found("offline").map(\.lastPathComponent) }
            private var sealed: [String] {
                let named = Dictionary(Offline.allEntries().filter { $0.sealed == true }.map { ($0.versionId.lowercased(), $0.name) }, uniquingKeysWith: { first, _ in first })
                return found("kept").filter { !["card", "kept-key", "list", "going"].contains($0.lastPathComponent) }.map { file in
                    let version = file.deletingLastPathComponent().lastPathComponent
                    return file.lastPathComponent == "object" ? named[version] ?? "\(version)/object" : "\(version)/\(file.lastPathComponent)"
                }
            }
            private func found(_ folder: String) -> [URL] {
                let root = home.appendingPathComponent(folder, isDirectory: true)
                return (FileManager.default.enumerator(at: root, includingPropertiesForKeys: [.isRegularFileKey])?.allObjects as? [URL] ?? [])
                    .filter { (try? $0.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true }
            }
        }

        private func kit() throws -> Kit {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            server.rotations.feedBySequence = true
            let bytes = Data("Dear all, the cabin is ours in July.".utf8)
            let letter = try sealed("Letter.txt", bytes, in: family, server: server)
            server.put(family.docs, family.photo, letter)
            server.objects[try #require(family.photo.currentVersion).id] = family.photoObject
            let home = FileManager.default.temporaryDirectory.appendingPathComponent("kept-\(UUID().uuidString)", isDirectory: true)
            return Kit(family: family, server: server, home: home, letter: letter, letterBytes: bytes)
        }

        /* A file in Docs with real content, as an upload leaves it; `over` gives a file already there its next version. */
        private func sealed(_ name: String, _ bytes: Data, in family: FamilyFixture, server: FamilyServer, over: (node: NodeView, key: Data)? = nil) throws -> NodeView {
            let key = try over?.key ?? Data(repeating: 7, count: 32)
            let node = try over?.node ?? FamilyFixture.node(id: try newId(kind: .node, scopeId: family.workspaceId).id, in: family.workspaceId, parent: family.docs.id,
                                                            parentKey: family.docsKey, key: key, kind: .file, name: name, writer: family.creator, parentKeyEpoch: 2)
            let versionId = try newId(kind: .version, scopeId: family.workspaceId).id
            let objectId = try newId(kind: .object, scopeId: family.workspaceId).id
            let (contentKey, nonce, suite) = (try randomBytes(length: 32), try randomBytes(length: 16), HushOSCore.contentSuite())
            let size = UInt64(bytes.count)
            let content = Content(workspaceId: family.workspaceId, objectId: objectId, suite: suite, key: contentKey, nonce: nonce, plaintextSize: size, thumbnailBytes: 0)
            let layout = try contentLayout(suite: suite, plaintextSize: size, thumbnailBytes: 0)
            var object = Data()
            var at = 0
            for index in 0 ..< layout.chunkCount {
                let length = Int(chunkLength(plaintextSize: size, index: index))
                object.append(try chunkEncrypt(content: content, index: index, plaintext: bytes.subdata(in: at ..< at + length)))
                at += length
            }
            server.objects[versionId] = object
            let envelope = try versionSeal(ctx: VersionContext(workspaceId: family.workspaceId, nodeId: node.id, versionId: versionId, objectId: objectId),
                                           nodeKey: key, contentKey: contentKey, plaintextSize: size, thumbnailBytes: 0).envelope
            return node.with(version: VersionView(id: versionId, objectId: objectId, contentKeyEnvelope: base64urlEncode(bytes: envelope), status: "ready", contentSuite: suite,
                                                  chunkCount: Int(layout.chunkCount), contentNonce: base64urlEncode(bytes: nonce), plaintextSize: nil,
                                                  ciphertextSize: String(object.count), readyAt: "2026-10-18T10:00:00.000Z"))
        }

        /* The server takes these changes, each past everything its feed has said, as it numbers them. */
        private func change(_ kit: Kit, _ nodes: NodeView...) {
            for node in nodes {
                let head = kit.server.lock.withLock { max(kit.server.tree.values.compactMap(\.changeSeq).max() ?? 0, kit.server.rotations.tombstones.map(\.changeSeq).max() ?? 0) }
                var row = node
                while (row.changeSeq ?? 0) <= head { row = row.with() }
                kit.server.put(row)
            }
        }

        private func on(_ kit: Kit, _ body: (FamilyFixture.Phone) async throws -> Void) async throws {
            try await Offline.$home.withValue(kit.home) {
                let phone = try await kit.family.phone(kit.server)
                defer { phone.done() }
                guard case .accepted = await phone.sync.sync(kit.family.summary) else { Issue.record("not accepted"); return }
                try await phone.vault.pullFamily(kit.family.workspaceId)
                try await body(phone)
            }
        }

        private func ask(_ id: String, _ kit: Kit, folder: String? = nil) -> FamilyKeep {
            FamilyKeep(family: kit.place, nodeId: id, folder: folder, mark: Offline.mark(family: kit.family.groupId, workspace: kit.family.workspaceId))
        }

        /* The file planned and its chunks fetched into a queue folder, as the background session leaves them. */
        private func fetched(_ id: String, _ kit: Kit, _ phone: FamilyFixture.Phone, folder: String? = nil) async throws -> (keep: FamilyKeep, directory: URL) {
            var keep = ask(id, kit, folder: folder)
            guard case .fetch(let plan) = await FamilyKeeps(vault: phone.vault, families: phone.sync).plan(keep) else { throw FamilyFailure(message: "not planned") }
            let directory = kit.home.appendingPathComponent("transfers/\(UUID().uuidString)", isDirectory: true)
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            for (index, range) in plan.ranges {
                let piece = try await phone.vault.api.range(try #require(URL(string: plan.url)), ByteRange(start: range[0], end: range[1]))
                try piece.write(to: directory.appendingPathComponent("chunk-\(index)"))
            }
            keep.plan = plan
            return (keep, directory)
        }

        private func keep(_ id: String, _ kit: Kit, _ phone: FamilyFixture.Phone, folder: String? = nil) async throws {
            let (keep, directory) = try await fetched(id, kit, phone, folder: folder)
            guard case .landed = await FamilyKeeps(vault: phone.vault, families: phone.sync).finish(keep, from: directory) else { Issue.record("not kept"); return }
        }

        /* Docs kept with Letter.txt in it, and Beach.jpg kept on its own. */
        private func keepBoth(_ kit: Kit, _ phone: FamilyFixture.Phone) async throws {
            let docs = try #require(await phone.vault.item(kit.family.docs.ref))
            Offline.rememberFolder(docs, family: kit.family.groupId)
            try await keep(kit.letter.id, kit, phone, folder: docs.id)
            try await keep(kit.family.photo.id, kit, phone)
        }

        private static let mine = "00000000-0000-4000-8000-000000000001"
        private static let theirs = "00000000-0000-4000-8000-000000000002"

        /* What is kept from the family, or one folder of it, removed as another process that found it out removes it. */
        private func removeElsewhere(_ kit: Kit, folder: String? = nil) throws {
            let session = try #require(Auth.testSession)
            try Offline.begin(kit.family.groupId, folder: folder, name: "Lindqvist family", for: session)
            Offline.finishRemovals(for: session)
        }

        /* The lists' lock, held as another process holds it. */
        private func locked<T>(_ body: () async throws -> T) async throws -> T {
            let file = open(Offline.lockPath, O_RDWR | O_CREAT, 0o600)
            try #require(file >= 0 && flock(file, LOCK_EX | LOCK_NB) == 0)
            defer { flock(file, LOCK_UN); close(file) }
            return try await body()
        }

        /* One file kept as this account's own and one as a share's, with their bytes. */
        private func keepOthers(shareWorkspace: String = "share-workspace") throws {
            for (id, name, workspace) in [(Self.mine, "mine", "own-workspace"), (Self.theirs, "theirs", shareWorkspace)] {
                let version = VersionView(id: "00000000-0000-4000-8000-00000000000f", objectId: "o", contentKeyEnvelope: "", status: "ready", contentSuite: 1, chunkCount: 1, contentNonce: "",
                                          plaintextSize: "3", ciphertextSize: "3", readyAt: nil)
                let item = Opened(node: NodeView(id: id, workspaceId: workspace, parentId: "p", kind: "file", keyEpoch: 1, parentKeyEpoch: 1, keyEnvelope: "",
                                                 metadataVersion: 1, metadataEnvelope: "", currentVersion: version, trashedAt: nil, changeSeq: 1, createdAt: nil, updatedAt: nil),
                                  metadata: NodeMetadata(name: "\(name).txt", mime: nil, size: 3, modified: nil, attributes: [:]), nodeKey: nil)
                try Offline.keepEarly(Offline.early(item), Data("abc".utf8))
            }
        }

        private func docsID(_ kit: Kit) -> Offline.KeptID { Offline.KeptID(id: kit.family.docs.id, workspaceId: kit.family.workspaceId, family: kit.family.groupId) }

        // MARK: The bytes, and what is recorded

        /*
         * A family file comes down through its family and is recorded as its own, apart from anything of
         * this account's or a share's: those never find it, though the workspace and ids are the same.
         * Fails if the record loses its family, or the copy lands where a share's would.
         */
        @Test func aKeptFamilyFileIsTheFamilysAndOnlyTheFamilysFindsIt() async throws {
            let kit = try kit()
            try await on(kit) { phone in
                try await keepBoth(kit, phone)
                let photo = try #require(Offline.entries().first { $0.id == kit.family.photo.id })
                #expect(photo.groupId == kit.family.groupId && photo.workspaceId == kit.family.workspaceId && photo.folderId == nil)
                #expect(photo.sealed == true && Offline.bytes(photo) == kit.family.photoBytes)
                let letter = try #require(Offline.entries().first { $0.id == kit.letter.id })
                #expect(letter.folderId == kit.family.docs.id)
                #expect(Offline.bytes(letter) == kit.letterBytes)
                let item = try #require(await phone.vault.item(kit.family.photo.ref))
                #expect(Offline.isSealed(item, family: kit.family.groupId))
                #expect(!Offline.isSealed(item), "a share's or own lookup was answered with the family's copy")
                // Not shared with this account and not its own: still not a share's to drop.
                #expect(Offline.forgetUnshared(own: "own-workspace", shared: []).isEmpty)
                #expect(Offline.entries().count == 2 && Offline.keptFolders().count == 1)
            }
        }

        /* A name that is a path, as only a changed client could have sealed it: never a file outside its own version's folder. */
        @Test(arguments: ["../../../../../../escaped.txt", "..", ".", "", "/etc/hosts", "a/b.txt"]) func aNameThatIsAPathStaysInItsFolder(name: String) {
            let home = FileManager.default.temporaryDirectory.appendingPathComponent("kept-\(UUID().uuidString)", isDirectory: true)
            Offline.$home.withValue(home) {
                let entry = Offline.Entry(id: Self.mine, name: name, versionId: Self.theirs, size: 1, mime: nil, keptAt: "2026-12-03T00:00:00Z", workspaceId: Self.mine, groupId: Self.theirs)
                #expect(Offline.file(for: entry).standardizedFileURL.deletingLastPathComponent().path
                    == home.appendingPathComponent("offline/family/\(Self.theirs)/\(Self.mine)/\(Self.mine)/\(Self.theirs)").standardizedFileURL.path)
            }
        }

        /* A list an earlier version wrote reads as it did: no family anywhere, and its files where they were. */
        @Test func aRecordFromBeforeFamiliesIsNoFamilys() throws {
            let entry = try JSONDecoder().decode(Offline.Entry.self, from: Data(#"{"id":"00000000-0000-4000-8000-000000000001","name":"a.txt","versionId":"00000000-0000-4000-8000-000000000002","keptAt":"2026-01-01T00:00:00Z","workspaceId":"w"}"#.utf8))
            let folder = try JSONDecoder().decode(Offline.KeptFolder.self, from: Data(#"{"id":"f","name":"F","workspaceId":"w","keptAt":"2026-01-01T00:00:00Z"}"#.utf8))
            #expect(entry.groupId == nil && folder.groupId == nil)
            #expect(Offline.file(for: entry).path.hasSuffix("/offline/\(Self.mine)/\(Self.theirs)/a.txt"))
        }

        // MARK: Removed

        /*
         * The server says this account isn't in the family any more: its kept files, kept folder and bytes
         * go in the wipe, what was kept of this account's own and of a share stays, and the removal is
         * said once. Fails if the wipe leaves what was kept, or takes another place's.
         */
        @Test func removedFromTheFamilyItsKeptFilesGoAndTheRestStays() async throws {
            let kit = try kit()
            try await on(kit) { phone in
                try await keepBoth(kit, phone)
                try keepOthers()
                Offline.recordKeepFailure(Offline.KeptID(id: "bad", workspaceId: kit.family.workspaceId, family: kit.family.groupId), folder: kit.family.docs.id, reason: "x")
                Offline.recordKeepFailure("other", folder: "elsewhere", reason: "y")
                kit.server.notMember = true
                #expect(await phone.sync.sync(kit.family.summary) == .wiped)
                #expect(Offline.entries().map(\.id).sorted() == [Self.mine, Self.theirs])
                #expect(Offline.keptFolders().isEmpty)
                #expect(kit.files == ["mine.txt", "theirs.txt"], "the family's plaintext outlived it")
                #expect(Offline.keepFailures().keys.sorted() == ["other"])
                #expect(Offline.takeRemovals().map(\.words) == ["2 files and folders were removed from this phone: you’re no longer in Lindqvist family."])
                #expect(Offline.takeRemovals().isEmpty, "said twice")
                let left = try String(contentsOf: kit.home.appendingPathComponent(Offline.FamiliesFile.path), encoding: .utf8)
                #expect(!left.contains("Lindqvist"), "the family's name stayed on the phone")
            }
        }

        /*
         * The sealed list is lost, with a file still to be sealed only on it: what was sealed is on it again, and the other isn't kept
         * any more, shown nowhere, and goes with the old folder. Fails if a file that nothing says whose it is comes on the list.
         */
        @Test func aLostListTakesBackOnlyWhatIsSealed() async throws {
            let kit = try kit()
            try await on(kit) { phone in
                try await keep(kit.letter.id, kit, phone)
                let row = try #require(await phone.vault.item(kit.family.photo.ref))
                try Offline.keepEarly(Offline.early(row, family: kit.family.groupId), Data("readable".utf8))
                try FileManager.default.removeItem(at: kit.home.appendingPathComponent("kept/list"))
                KeptLists.clear()
            }
            try await on(kit) { phone in
                try await phone.vault.startKept()
                #expect(Offline.entries().map(\.id) == [kit.letter.id])
                let row = try #require(await phone.vault.item(kit.family.photo.ref))
                #expect(Offline.localCopy(of: row, family: kit.family.groupId) == nil && !Offline.isHere(row, family: kit.family.groupId))
                #expect(await phone.vault.sealKept().isEmpty)
                #expect(kit.files == ["Letter.txt"] && !FileManager.default.fileExists(atPath: kit.home.appendingPathComponent("offline").path))
            }
        }

        /*
         * The last account couldn't delete a file it had kept, one this account has too. Nothing is begun until it can go; till
         * then it isn't opened for this account either. Then this account keeps its own. Fails if the other's is on this one's
         * list, or opens as this one's.
         */
        @Test func whatTheAccountBeforeLeftNeverComesOnTheList() async throws {
            let kit = try kit()
            try await on(kit) { phone in
                let row = try #require(await phone.vault.item(kit.letter.ref)), group = kit.family.groupId
                let file = try Offline.keepEarly(Offline.early(row, family: group), Data("theirs".utf8)), folder = file.deletingLastPathComponent()
                try #require(Offline.localCopy(of: row, family: group) != nil)
                try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: folder.path)
                Offline.forgetAll()
                await #expect(throws: KeptDoubt.unreadable) { try await phone.vault.startKept() }
                #expect(Offline.entries().isEmpty && Offline.localCopy(of: row, family: group) == nil)
                #expect(try Offline.keptFile(of: row, family: group) == nil)
                try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: folder.path)

                try await phone.vault.startKept()
                #expect(!FileManager.default.fileExists(atPath: file.path))
                #expect(Offline.entries().isEmpty && Offline.isKnown())
            }
        }

        /*
         * What a start finds that can't be opened here is said until the person removes it, one of a later HushOS apart, and Remove
         * takes that and no other version. Fails if it is hidden, if a good file goes with it, or if one kept anew is still said to be shut.
         */
        @Test func whatDoesntOpenIsSaidAndGoesByItself() async throws {
            let kit = try kit()
            let (family, manager) = (kit.family, FileManager.default)
            func folder(_ node: NodeView) throws -> URL {
                kit.home.appendingPathComponent("kept/family/\(family.groupId)/\(family.workspaceId)/\(node.id)/\(try #require(node.currentVersion).id)")
            }
            func id(_ node: NodeView) -> Offline.KeptID { Offline.KeptID(id: node.id, workspaceId: family.workspaceId, family: family.groupId) }
            let (letter, photo) = (try folder(kit.letter), try folder(family.photo))
            // Its card says another version: it opens nowhere else, and no list names it.
            let stray = photo.deletingLastPathComponent().appendingPathComponent(UUID().uuidString.lowercased())
            try await on(kit) { phone in
                try await keepBoth(kit, phone)
                KeptLists.clear()
            }
            try manager.copyItem(at: photo, to: stray)
            for (file, at, byte) in [(letter.appendingPathComponent("card"), 0, UInt8(3)), (photo.appendingPathComponent("card"), 9, UInt8(0))] {
                var bytes = [UInt8](try Data(contentsOf: file))
                bytes[at] = at == 0 ? byte : ~bytes[at]
                try Data(bytes).write(to: file)
            }
            try await on(kit) { phone in
                try await phone.vault.startKept()
                let shut = Offline.unopened()
                #expect(shut.isNewer(id(kit.letter)) == true && shut.isNewer(id(family.photo)) == false)
                #expect(shut.unnamed.map(\.count) == [1] && shut.unnamed.first?.newer == false)
                #expect(Offline.forget(try #require(shut.unnamed.first)))
                #expect(!manager.fileExists(atPath: stray.path) && manager.fileExists(atPath: letter.path) && manager.fileExists(atPath: photo.path))
                #expect(Offline.entries().count == 2)

                #expect(Offline.forget(id(family.photo)))
                try await keep(family.photo.id, kit, phone)
                #expect(Offline.unopened().isNewer(id(family.photo)) == nil && Offline.unopened().isNewer(id(kit.letter)) == true)
                #expect(Offline.forget(id(kit.letter)))
                #expect(!manager.fileExists(atPath: letter.path) && Offline.unopened().isEmpty)
            }
        }

        /*
         * The kept key is gone or damaged: everything here is said to be shut, and stays with the key as it is. Once the person has
         * removed it, files are kept again. Fails if nothing is shown, or if this phone never keeps a file again.
         */
        @Test(arguments: [nil, "damaged"]) func whereTheKeyDoesntOpenRemoveIsTheWayOut(key: String?) async throws {
            let kit = try kit()
            let file = kit.home.appendingPathComponent("kept/kept-key")
            try await on(kit) { phone in
                try await keepBoth(kit, phone)
                KeptLists.clear()
            }
            try FileManager.default.removeItem(at: file)
            if let key { try Data(key.utf8).write(to: file) }
            try await on(kit) { phone in
                for _ in 0 ..< 2 { await #expect(throws: KeptDoubt.self) { try await phone.vault.startKept() } }
                #expect((try? Data(contentsOf: file)) == key.map { Data($0.utf8) })
                let shut = Offline.unopened()
                #expect(Offline.entries().isEmpty && shut.unnamed.map(\.count) == [2])
                #expect(Offline.forget(try #require(shut.unnamed.first)))
                #expect(kit.files.isEmpty && Offline.unopened().isEmpty)

                try await phone.vault.startKept()
                try await keep(kit.family.photo.id, kit, phone)
                #expect(Offline.entries().first.flatMap(Offline.bytes) == kit.family.photoBytes)
            }
        }

        /*
         * The same, and the last file's removal was cut short once it was written down: the next start finishes it, and files are kept
         * again. Fails if the card it left holds up a new key for ever.
         */
        @Test(arguments: [nil, "damaged"]) func aRemovalCutShortHoldsUpNoNewKey(key: String?) async throws {
            struct Stopped: Error {}
            let kit = try kit(), family = kit.family
            let file = kit.home.appendingPathComponent("kept/kept-key")
            try await on(kit) { phone in
                try await keep(family.photo.id, kit, phone)
                KeptLists.clear()
                try FileManager.default.removeItem(at: file)
                if let key { try Data(key.utf8).write(to: file) }
                let version = try #require(family.photo.currentVersion).id, userId = await phone.vault.session.userId
                let place = try #require(KeptPlace(workspace: family.workspaceId, node: family.photo.id, version: version, family: family.groupId))
                let store = KeptStore(userId: userId, step: { if $0 == "delete card" { throw Stopped() } })
                #expect(throws: Stopped.self) { try store.remove(place, nil) }
                #expect(store.has(place))
            }
            try await on(kit) { phone in
                try await phone.vault.startKept()
                #expect(kit.files.isEmpty)
                try await keep(family.photo.id, kit, phone)
                #expect(Offline.entries().first.flatMap(Offline.bytes) == family.photoBytes)
            }
        }

        /* A removal that a stop, or the disk, cut short, with the file off the list: the next start finishes it. Fails if the file stays readable. */
        @Test func aRemovalCutShortIsFinishedByTheNextStart() async throws {
            let kit = try kit()
            try await on(kit) { phone in
                try await phone.vault.startKept()
                let entry = Offline.Entry(id: Self.mine, name: "mine.txt", versionId: Self.theirs, size: 3, mime: nil, keptAt: "2026-12-22T10:00:00Z",
                                          workspaceId: kit.family.workspaceId, folderId: nil)
                let file = Offline.file(for: entry), version = file.deletingLastPathComponent()
                try FileManager.default.createDirectory(at: version, withIntermediateDirectories: true)
                try Data("abc".utf8).write(to: file)
                try #require(Offline.write([entry]))
                try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: version.path)
                #expect(!Offline.forget(entry))
                try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: version.path)
                #expect(kit.files.contains("mine.txt"))
            }
            try await on(kit) { phone in
                try await phone.vault.startKept()
                #expect(Offline.entries().isEmpty)
                _ = await phone.vault.sealKept()
            }
            #expect(kit.files.isEmpty)
        }

        /*
         * What a stop left readable beside the sealed one that replaced it, of an older version or of the same: gone at the next start,
         * whether the file is still kept or was removed, by itself or with its folder.
         */
        @Test(arguments: ["start", "file", "folder"]) func aReadableVersionAStopLeftGoes(with way: String) async throws {
            let kit = try kit()
            try await on(kit) { phone in
                try await keepBoth(kit, phone)
                let entry = try #require(Offline.entries().first { $0.id == kit.letter.id })
                try #require(entry.sealed == true)
                for (version, name) in [(UUID().uuidString.lowercased(), "before.txt"), (entry.versionId, "same.txt")] {
                    let folder = Offline.folder(for: entry).appendingPathComponent(version, isDirectory: true)
                    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
                    try Data(name.utf8).write(to: folder.appendingPathComponent(name))
                }
                if way == "file" { Offline.forget(entry) }
                if way == "folder" { Offline.forgetFolder(docsID(kit)) }
            }
            try await on(kit) { phone in _ = await phone.vault.sealKept() }
            #expect(kit.files == (way == "start" ? ["Beach.jpg", "Letter.txt"] : ["Beach.jpg"]))
        }

        /*
         * A folder is proven a family's while the list of what is kept can't be told: what was kept of it as a share's goes once
         * it can, and the screens hear of it.
         */
        @Test func whatWasKeptAsAShareGoesOnceTheListCanBeTold() async throws {
            let kit = try kit()
            let photo = kit.family.photo
            let entry = Offline.Entry(id: photo.id, name: "Beach.jpg", versionId: try #require(photo.currentVersion).id, size: 6, mime: nil, keptAt: "2026-12-22T10:00:00Z",
                                      workspaceId: kit.family.workspaceId, folderId: nil)
            let list = kit.home.appendingPathComponent("kept/list")
            var good = Data()
            try await Offline.$home.withValue(kit.home) {
                let phone = try await kit.family.phone(kit.server)
                defer { phone.done() }
                try await phone.vault.startKept()
                let file = Offline.file(for: entry)
                try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
                try Data("before".utf8).write(to: file)
                try #require(Offline.write([entry]))
                good = try Data(contentsOf: list)
                try Data(count: good.count).write(to: list)
                KeptLists.clear()
            }
            try await on(kit) { phone in
                #expect(!Offline.isKnown() && kit.files == ["Beach.jpg"])
                try good.write(to: list)
                try await phone.vault.startKept()
                #expect(Offline.entries().isEmpty && kit.files.isEmpty)
                #expect(await phone.vault.takeEvicted().contains(photo.id))
            }
        }

        /*
         * A start comes while a file's newer version is on its way: the older one, still readable, stays until that one is kept,
         * and what came down is kept. And one that found its version readable, with nothing to name it, isn't recorded once the
         * removal that had left it there is finished.
         */
        @Test func aStartTakesNothingFromAKeepUnderWay() async throws {
            let kit = try kit()
            try await on(kit) { phone in
                try await phone.vault.startKept()
                let row = try #require(await phone.vault.item(kit.letter.ref))
                let file = try Offline.keepEarly(Offline.early(row, family: kit.family.groupId), Data("before".utf8))
                change(kit, try sealed("Letter.txt", Data("after".utf8), in: kit.family, server: kit.server, over: (kit.letter, Data(repeating: 7, count: 32))))
                try await phone.vault.pullFamily(kit.family.workspaceId)
                let (keep, directory) = try await fetched(kit.letter.id, kit, phone)

                let next = try await kit.family.phone(kit.server)
                defer { next.done() }
                try await next.vault.startKept()
                #expect(FileManager.default.fileExists(atPath: file.path))
                guard case .landed = await FamilyKeeps(vault: phone.vault, families: phone.sync).finish(keep, from: directory) else { Issue.record("not kept"); return }
                #expect(Offline.entries().first.flatMap(Offline.bytes) == Data("after".utf8))

                let node = NodeView(id: Self.mine, workspaceId: UUID().uuidString.lowercased(), parentId: "p", kind: "file", keyEpoch: 1, parentKeyEpoch: 1, keyEnvelope: "",
                                    metadataVersion: 1, metadataEnvelope: "", currentVersion: row.node.currentVersion, trashedAt: nil, changeSeq: 1, createdAt: nil, updatedAt: nil)
                let mine = Opened(node: node, metadata: NodeMetadata(name: "mine.txt", mime: nil, size: 5, modified: nil, attributes: [:]), nodeKey: nil)
                let gate = await phone.vault.copyGate(familyWorkspace: nil), entry = Offline.early(mine)
                // Removed, and its bytes couldn't go yet: a keep finds nothing of them.
                let found = try Offline.keepEarly(entry, Data("found".utf8))
                try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: found.deletingLastPathComponent().path)
                try #require(!Offline.forget(Offline.KeptID(mine, family: nil)))
                try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: found.deletingLastPathComponent().path)
                try #require(FileManager.default.fileExists(atPath: found.path))
                #expect(!Offline.isHere(mine))
                await #expect(throws: DriveAPIError.self) { try await phone.vault.recordKept(mine, folder: nil, gate: gate) }
                #expect(!Offline.isKept(Offline.KeptID(mine, family: nil)))
            }
        }

        /*
         * The list of what is kept can't be opened as the family goes: the family's files go all the same, nobody else's do,
         * and the removal stays noted until the list names none of them. Fails if the files wait for the list, or if one that
         * is read again later names what is gone.
         */
        @Test func aRemovalNeedsNoListThatOpensAndIsFinishedOnceOneDoes() async throws {
            let kit = try kit()
            try await on(kit) { phone in
                try await keepBoth(kit, phone)
                try keepOthers()
                let list = kit.home.appendingPathComponent("kept/list")
                let good = try Data(contentsOf: list)
                let key = try #require(KeptLists.sealed).key, userId = await phone.vault.session.userId
                let next = {
                    KeptLists.clear()
                    KeptLists.opened(key, userId: userId)
                }
                try Data(count: good.count).write(to: list)
                next()
                #expect(!Offline.isKnown())
                kit.server.notMember = true
                #expect(await phone.sync.sync(kit.family.summary) == .wiped)
                #expect(!FileManager.default.fileExists(atPath: kit.home.appendingPathComponent("kept/family/\(kit.family.groupId.lowercased())").path))
                #expect(Offline.families().going.count == 1)

                try good.write(to: list)
                next()
                Offline.finishRemovals(for: await phone.vault.session)
                #expect(Offline.entries().map(\.id).sorted() == [Self.mine, Self.theirs])
                #expect(kit.files == ["mine.txt", "theirs.txt"])
                #expect(Offline.families().going.isEmpty)
            }
        }

        /*
         * A keep asked for before the removal is still under way when it ends: the family's name it read, and its failure, are
         * not written back. Fails if either names a family this phone let go of.
         */
        @Test func aKeepUnderWayAsTheFamilyGoesWritesNothingOfItAfter() async throws {
            let kit = try kit()
            try await on(kit) { phone in
                let late = ask(kit.family.photo.id, kit, folder: kit.family.docs.id)
                try await keepBoth(kit, phone)
                kit.server.notMember = true
                #expect(await phone.sync.sync(kit.family.summary) == .wiped)
                Offline.note(family: kit.family.groupId, name: "Lindqvist family", for: await phone.vault.session, keep: late)
                phone.vault.recordKeepFailure(late.keptID, folder: kit.family.docs.id, reason: "x", keep: late)
                #expect(Offline.keepFailures().isEmpty)
                #expect(Offline.families().names.isEmpty, "the name of a family that went is kept again")
            }
        }

        @Test func oneThingKeptIsNamedWhenItGoes() async throws {
            let kit = try kit()
            try await on(kit) { phone in
                try await keep(kit.family.photo.id, kit, phone)
                // Found by route 2's list rather than a sync.
                (kit.server.listed, kit.server.notMember) = (false, true)
                #expect(try await phone.sync.listReconciling().removed == [kit.family.groupId])
                #expect(kit.files.isEmpty)
                #expect(Offline.takeRemovals().map(\.words) == ["“Beach.jpg” was removed from this phone: you’re no longer in Lindqvist family."])
            }
        }

        /* Leaving from this phone takes the copies, which the confirmation said, and says nothing after. */
        @Test func leavingFromThisPhoneTakesTheCopiesAndSaysNothingAfter() async throws {
            let kit = try kit()
            try await on(kit) { phone in
                try await keepBoth(kit, phone)
                #expect(FamilyLeave.body(family: "Lindqvist family", members: nil, kept: Offline.keeps(family: kit.family.groupId)).hasSuffix("Files from Lindqvist family kept on this iPhone are removed."))
                guard case .left(let removed, _) = try await phone.sync.leave(kit.family.groupId, endsLapsed: []) else { Issue.record("not left"); return }
                #expect(removed.state == .wiped)
                #expect(kit.files.isEmpty && Offline.entries().isEmpty && Offline.keptFolders().isEmpty)
                #expect(Offline.takeRemovals().isEmpty)
                #expect(FamilyLeave.body(family: "Lindqvist family", members: nil, kept: Offline.keeps(family: kit.family.groupId)) == FamilyLeave.whatGoes)
            }
        }

        /*
         * No answer, a server in trouble, and a family shown another member list (refused): none of them
         * deletes a copy, each still opens from its record, and nothing is refreshed while refused, whatever
         * the feed says. Fails if a refusal forgets what was kept, as it does what was opened.
         */
        @Test func aCheckWithNoAnswerOrARefusalDeletesNothing() async throws {
            let kit = try kit()
            try await on(kit) { phone in
                try await keepBoth(kit, phone)
                let before = (kit.files, Offline.entries(), Offline.keptFolders())
                func unchanged(_ when: Comment) {
                    #expect(kit.files == before.0, when)
                    #expect(Offline.entries() == before.1 && Offline.keptFolders() == before.2, when)
                }
                kit.server.rostersFail = true
                guard case .failed = await phone.sync.sync(kit.family.summary) else { Issue.record("accepted without an answer"); return }
                unchanged("no answer")
                kit.server.rostersFail = false
                kit.server.serve(chain: [kit.family.r1, kit.family.r2, kit.family.r3])
                guard case .accepted = await phone.sync.sync(kit.family.summary) else { Issue.record("roster 3 not accepted"); return }
                unchanged("accepted again")
                kit.server.serve(chain: [kit.family.r1, kit.family.r2, kit.family.r3Fork, kit.family.r4Fork])
                guard case .fork = await phone.sync.sync(kit.family.summary) else { Issue.record("no warning"); return }
                unchanged("refused")
                // The server now says the kept things are gone: not heard from a family that is refused.
                kit.server.rotations.tombstones = [(kit.family.photo.id, 90), (kit.family.docs.id, 91)]
                #expect(await phone.sync.followKept(kit.family.groupId, pulling: true).fetch.isEmpty)
                unchanged("refused, and its feed asked")
                #expect(Offline.bytes(try #require(Offline.entries().first { $0.id == kit.family.photo.id })) == kit.family.photoBytes)
                #expect(Offline.takeRemovals().isEmpty)
            }
        }

        /*
         * A copy whose chunks are down when the family goes: found by another process (the Files extension
         * deletes what was kept while the app still holds the family open) or by this one. It leaves no
         * bytes, no record and no notice of its own. Fails if the copy's mark isn't asked again as it is
         * recorded.
         */
        @Test(arguments: [true, false]) func aCopyThatFinishesAfterTheRemovalLeavesNothing(elsewhere: Bool) async throws {
            let kit = try kit()
            try await on(kit) { phone in
                let (keep, directory) = try await fetched(kit.family.photo.id, kit, phone)
                if elsewhere {
                    try removeElsewhere(kit)
                    #expect(await phone.sync.lastCheckAccepted(kit.family.groupId), "the app knows already: not the case tested")
                } else {
                    kit.server.notMember = true
                    #expect(await phone.sync.sync(kit.family.summary) == .wiped)
                }
                guard case .ended = await FamilyKeeps(vault: phone.vault, families: phone.sync).finish(keep, from: directory) else { Issue.record("kept for nobody"); return }
                #expect(Offline.entries().isEmpty)
                #expect(kit.files.isEmpty)
                #expect(try FileManager.default.contentsOfDirectory(atPath: directory.path).allSatisfy { $0.hasPrefix("chunk-") }, "its plaintext stayed in the queue")
            }
        }

        /*
         * The same, the removal landing while the copy is being decrypted: what decides is asked under the
         * lock the copy is recorded under, after its last byte. Fails if it is asked only as the copy begins.
         */
        @Test func aRemovalWhileTheCopyIsMadeIsSeenWhereItIsRecorded() async throws {
            let kit = try kit()
            try await on(kit) { phone in
                let (keep, directory) = try await fetched(kit.family.photo.id, kit, phone)
                // Past the first look, with the mark it was asked for under.
                try removeElsewhere(kit, folder: kit.family.workspaceId)
                await #expect(throws: Offline.KeepEnded.self) {
                    try await phone.vault.assembleFamilyKeep(try #require(keep.plan), kit.family.photo.ref, family: kit.family.groupId, folder: nil, mark: keep.mark, from: directory)
                }
                #expect(kit.files.isEmpty && Offline.entries().isEmpty)
            }
        }

        /*
         * The next start, with the folder not proven yet: a share of the same workspace is kept beside what was
         * kept as the family's. Route 25 then proves the workspace the family's: the share's copy goes, the
         * family's stays. Fails if a proof goes by workspace alone.
         */
        @Test func aProofTakesWhatWasKeptAsAShareAndNotWhatWasKeptAsTheFamilys() async throws {
            let kit = try kit()
            try await on(kit) { phone in try await keepBoth(kit, phone) }
            try await Offline.$home.withValue(kit.home) {
                let later = try await kit.family.phone(kit.server)
                defer { later.done() }
                try keepOthers(shareWorkspace: kit.family.workspaceId)
                guard case .accepted = await later.sync.sync(kit.family.summary) else { Issue.record("not accepted"); return }
                #expect(Set(Offline.entries().map(\.id)) == [kit.family.photo.id, kit.letter.id, Self.mine])
                #expect(Offline.keptFolders().map(\.id) == [kit.family.docs.id])
                #expect(kit.files == ["Beach.jpg", "Letter.txt", "mine.txt"])
            }
        }

        /*
         * A removal stopped before its files were deleted: the next start finishes it, asking nobody, and
         * says it as it was found. Fails if nothing is written down before the first file goes, or the
         * next start doesn't look.
         */
        @Test(arguments: [false, true]) func aRemovalCutShortIsFinishedAtTheNextStart(folder: Bool) async throws {
            let kit = try kit()
            try await on(kit) { phone in
                try await keepBoth(kit, phone)
                try keepOthers()
                // Stopped right after it was noted: a family, or only one folder of it.
                try Offline.begin(kit.family.groupId, folder: folder ? kit.family.workspaceId : nil, name: "Lindqvist family", for: try #require(Auth.testSession))
                #expect(Offline.entries().map(\.id).sorted() == [Self.mine, Self.theirs], "still listed while it is being removed")
            }
            #expect(kit.files.contains("Beach.jpg"))
            try await Offline.$home.withValue(kit.home) {
                // The server answers nothing at all.
                kit.server.groupsFail = true
                let next = try await kit.family.phone(kit.server)
                defer { next.done() }
                await next.sync.removalsFinished.value
                #expect(kit.files == ["mine.txt", "theirs.txt"])
                #expect(Offline.allEntries().map(\.id).sorted() == [Self.mine, Self.theirs] && Offline.allFolders().isEmpty)
                #expect(Offline.families().going.isEmpty)
                // Only leaving the family is said: a folder it deleted is not.
                #expect(Offline.takeRemovals().count == (folder ? 0 : 1))
            }
        }

        /*
         * A copy with no record of its family here (its device record went, the copy didn't): route 2 doesn't
         * list the family, so the server is asked, and its not-member takes the copy. No answer leaves it.
         * Fails if only families with a device record are asked about.
         */
        @Test func aCopyThatOutlivedTheFamilysRecordGoesOnceTheServerSaysNotMember() async throws {
            let kit = try kit()
            try await on(kit) { phone in
                try await keepBoth(kit, phone)
                phone.records.delete(userId: kit.family.member.userId, groupId: kit.family.groupId)
            }
            try await Offline.$home.withValue(kit.home) {
                let later = try await kit.family.phone(kit.server)
                defer { later.done() }
                kit.server.listed = false
                kit.server.rostersFail = true
                _ = try await later.sync.listReconciling()
                #expect(Offline.entries().count == 2, "no answer took a copy")
                (kit.server.rostersFail, kit.server.notMember) = (false, true)
                #expect(try await later.sync.listReconciling().removed == [kit.family.groupId])
                #expect(kit.files.isEmpty && Offline.entries().isEmpty && Offline.keptFolders().isEmpty)
            }
        }

        /* One folder the family deleted takes what was kept from it, and says nothing about leaving; a list that didn't load takes nothing. */
        @Test func aFolderTheFamilyNoLongerHasTakesItsCopies() async throws {
            let kit = try kit()
            try await on(kit) { phone in
                try await keepBoth(kit, phone)
                let (late, directory) = try await fetched(kit.family.photo.id, kit, phone)
                kit.server.spacesFail = true
                _ = await phone.sync.sync(kit.family.summary)
                #expect(Offline.entries().count == 2)
                (kit.server.spacesFail, kit.server.areaListed) = (false, false)
                guard case .accepted = await phone.sync.sync(kit.family.summary) else { Issue.record("not accepted"); return }
                #expect(kit.files.isEmpty && Offline.entries().isEmpty && Offline.keptFolders().isEmpty)
                #expect(Offline.takeRemovals().isEmpty)
                guard case .ended = await FamilyKeeps(vault: phone.vault, families: phone.sync).finish(late, from: directory) else { Issue.record("kept from a deleted folder"); return }
                #expect(kit.files.isEmpty)
            }
        }

        // MARK: Kept current

        /*
         * What the folder's feed says: a file trashed, moved out of the kept folder, or deleted for good
         * leaves the phone; one kept on its own stays through a move. Fails if a kept folder is only ever
         * added to, or a move is taken for a deletion.
         */
        @Test func aFileTrashedMovedOutOrDeletedLeavesThePhone() async throws {
            let kit = try kit()
            let second = try sealed("Map.txt", Data("north".utf8), in: kit.family, server: kit.server)
            let third = try sealed("List.txt", Data("rope".utf8), in: kit.family, server: kit.server)
            kit.server.put(second, third)
            try await on(kit) { phone in
                try await keepBoth(kit, phone)
                for node in [second, third] { try await keep(node.id, kit, phone, folder: kit.family.docs.id) }
                #expect(kit.files == ["Beach.jpg", "Letter.txt", "List.txt", "Map.txt"])
                let moved = try nodeWrap(ctx: NodeKeyContext(workspaceId: kit.family.workspaceId, nodeId: second.id, parentId: kit.family.rootId, parentKeyEpoch: 1, keyEpoch: 1),
                                         parentKey: kit.family.rootKey, nodeKey: Data(repeating: 7, count: 32))
                change(kit, kit.letter.with(trashedAt: "2026-12-01T00:00:00.000Z"),
                       second.with(parentId: kit.family.rootId, parentKeyEpoch: 1, keyEnvelope: base64urlEncode(bytes: moved)))
                kit.server.lock.withLock { kit.server.tree[third.id] = nil; kit.server.rotations.tombstones = [(third.id, 50)] }
                let look = await phone.sync.followKept(kit.family.groupId, pulling: true)
                #expect(look.changed && look.fetch.isEmpty)
                #expect(Offline.entries().map(\.id) == [kit.family.photo.id])
                #expect(Offline.isFolderKept(docsID(kit)))
                #expect(kit.files == ["Beach.jpg"])
                // The folder itself in the Trash: it stops being kept.
                change(kit, kit.family.docs.with(trashedAt: "2026-12-01T00:00:00.000Z"))
                _ = await phone.sync.followKept(kit.family.groupId, pulling: true)
                #expect(!Offline.isFolderKept(docsID(kit)))
                #expect(kit.files == ["Beach.jpg"])
            }
        }

        /* Added to the kept folder or replaced: handed back to come down, and the new version takes the old one's place. Renamed: renamed here. */
        @Test func whatIsAddedReplacedOrRenamedComesDown() async throws {
            let kit = try kit()
            try await on(kit) { phone in
                try await keepBoth(kit, phone)
                let added = try sealed("Map.txt", Data("north".utf8), in: kit.family, server: kit.server)
                let bytes = Data("Dear all, it is August after all.".utf8)
                let replaced = try sealed("", bytes, in: kit.family, server: kit.server, over: (kit.letter, Data(repeating: 7, count: 32)))
                let renamed = try metadataSeal(ctx: MetadataContext(workspaceId: kit.family.workspaceId, nodeId: kit.family.photo.id, metadataVersion: 2), nodeKey: kit.family.photoKey,
                                               metadata: NodeMetadata(name: "Shore.jpg", mime: "image/jpeg", size: nil, modified: nil, attributes: [:]))
                change(kit, added, replaced, kit.family.photo.with(metadataVersion: 2, metadataEnvelope: base64urlEncode(bytes: renamed)))
                let look = await phone.sync.followKept(kit.family.groupId, pulling: true)
                #expect(Set(look.fetch.map(\.item.id)) == [added.id, kit.letter.id])
                #expect(look.fetch.allSatisfy { $0.folder?.id == kit.family.docs.id })
                for item in look.fetch.map(\.item) { try await keep(item.id, kit, phone, folder: kit.family.docs.id) }
                #expect(kit.files == ["Letter.txt", "Map.txt", "Shore.jpg"], "an earlier version or name stayed")
                #expect(Offline.bytes(try #require(Offline.entries().first { $0.id == kit.letter.id })) == bytes)
                let again = await phone.sync.followKept(kit.family.groupId, pulling: true)
                #expect(again.fetch.isEmpty && !again.changed, "asked for again what is here")
            }
        }

        /*
         * The Files extension names a kept family file by its card, and only where the card is of the name the file has now. The app
         * sees to that: after a rename anywhere, and for a card from before it said which name it is of. Fails if such a file never
         * opens in Files without a network again.
         */
        @Test(arguments: ["renamed", "an earlier app's"]) func aCardFollowsItsFilesName(what: String) async throws {
            let kit = try kit()
            try await on(kit) { phone in
                try await keep(kit.family.photo.id, kit, phone)
                let place = try #require(Offline.entries().first.flatMap(KeptPlace.init))
                let (store, key) = (KeptStore(userId: kit.family.member.userId), try await phone.vault.keepable())
                var card: CopyCard? { store.held(place, key)?.card }
                #expect(card?.metadataVersion == kit.family.photo.metadataVersion, "a new keep doesn't say which name it is of")
                if what == "renamed" {
                    let renamed = try metadataSeal(ctx: MetadataContext(workspaceId: kit.family.workspaceId, nodeId: kit.family.photo.id, metadataVersion: 2), nodeKey: kit.family.photoKey,
                                                   metadata: NodeMetadata(name: "Shore.jpg", mime: "image/jpeg", size: nil, modified: nil, attributes: [:]))
                    change(kit, kit.family.photo.with(metadataVersion: 2, metadataEnvelope: base64urlEncode(bytes: renamed)))
                } else { try store.renew(place, key) { $0.metadataVersion = nil; return true } }
                // The disk doesn't give it at first: that is no card brought up to date.
                let file = store.folder(place).appendingPathComponent("card").path
                try FileManager.default.setAttributes([.posixPermissions: 0], ofItemAtPath: file)
                _ = await phone.sync.followKept(kit.family.groupId, pulling: true)
                try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file)
                _ = await phone.sync.followKept(kit.family.groupId, pulling: true)
                #expect(card?.name == (what == "renamed" ? "Shore.jpg" : "Beach.jpg"))
                #expect(card?.metadataVersion == (what == "renamed" ? 2 : kit.family.photo.metadataVersion))
                #expect(Offline.entries().first.flatMap(Offline.bytes) == kit.family.photoBytes)
            }
        }

        /*
         * No verdict deletes nothing: a feed with no answer, and a row whose key a change on its way hasn't
         * reached (it doesn't open here). One the feed no longer names goes only on the server's own 404 for it, never a
         * proxy's, nor while the family's folder is refused as a whole; and only once the family, asked again after it, is
         * still accepted.
         */
        @Test func nothingIsDeletedWithoutAnAnswerAboutIt() async throws {
            let kit = try kit()
            try await on(kit) { phone in
                try await keepBoth(kit, phone)
                kit.server.rotations.feedFails = true
                #expect(await !phone.sync.followKept(kit.family.groupId, pulling: true).changed)
                #expect(kit.files == ["Beach.jpg", "Letter.txt"])
                kit.server.rotations.feedFails = false
                // Re-keyed under a key this phone doesn't hold yet.
                change(kit, kit.letter.with(keyEpoch: 9, keyEnvelope: base64urlEncode(bytes: Data(repeating: 1, count: 72))))
                #expect(await !phone.sync.followKept(kit.family.groupId, pulling: true).changed)
                #expect(kit.files == ["Beach.jpg", "Letter.txt"])
            }
            // A later start, whose feed from the beginning names neither: the server is asked about each by itself.
            try await Offline.$home.withValue(kit.home) {
                let later = try await kit.family.phone(kit.server)
                defer { later.done() }
                guard case .accepted = await later.sync.sync(kit.family.summary) else { Issue.record("not accepted"); return }
                kit.server.lock.withLock { kit.server.tree[kit.family.photo.id] = nil }
                let photo = kit.family.photo.id
                nonisolated(unsafe) var asked = false
                kit.server.keptRoute = { _, path, _, _ in path == ["nodes", photo, "versions"] ? (404, ["message": "Not found."]) : nil }
                _ = await later.sync.followKept(kit.family.groupId, pulling: true)
                #expect(kit.files == ["Beach.jpg", "Letter.txt"], "a proxy's 404 took a copy")
                kit.server.keptRoute = { _, path, _, _ in
                    if path == ["nodes", photo, "versions"] { asked = true }
                    return asked && path.last == "changes" ? (404, ["code": "not-found", "message": "This item no longer exists."]) : nil
                }
                _ = await later.sync.followKept(kit.family.groupId, pulling: true)
                #expect(asked && kit.files == ["Beach.jpg", "Letter.txt"], "a folder refused as a whole took a copy")
                kit.server.keptRoute = nil
                kit.server.rostersFail = true
                _ = await later.sync.followKept(kit.family.groupId, pulling: true)
                #expect(kit.files == ["Beach.jpg", "Letter.txt"], "a 404 took a copy while the family didn't answer")
                kit.server.rostersFail = false
                guard case .accepted = await later.sync.sync(kit.family.summary) else { Issue.record("not accepted again"); return }
                _ = await later.sync.followKept(kit.family.groupId, pulling: true)
                #expect(kit.files == ["Letter.txt"], "a file the server no longer has stayed, or one it has went")
            }
        }

        // MARK: The queue

        /*
         * A background launch: nothing of the family is open in the process. With no answer about the family,
         * or the family refused, the copy waits and nothing is asked of the store; once accepted it is planned and kept from
         * the stored record. Fails if a keep falls back to another path or gives up on no answer.
         */
        @Test func aKeepInAFreshProcessWaitsForTheFamilyAndThenGoes() async throws {
            let kit = try kit()
            var records: FamilyRecords?
            var stored = Data()
            try await on(kit) { phone in
                records = phone.records
                stored = try JSONEncoder().encode(ask(kit.letter.id, kit))
            }
            try await Offline.$home.withValue(kit.home) {
                let later = try await kit.family.phone(kit.server, records: records)
                defer { later.done() }
                let keep = try JSONDecoder().decode(FamilyKeep.self, from: stored)
                let keeps = FamilyKeeps(vault: later.vault, families: later.sync)
                kit.server.clearRequests()
                kit.server.rostersFail = true
                guard case .wait = await keeps.plan(keep) else { Issue.record("no answer wasn't a wait"); return }
                kit.server.rostersFail = false
                // A member list shorter than the one this phone accepted: a rollback, refused.
                kit.server.serve(chain: [kit.family.r1], ignoringAfter: true)
                guard case .wait = await keeps.plan(keep) else { Issue.record("a refused family wasn't a wait"); return }
                #expect(!kit.server.requested("/api/drive/versions/\(try #require(kit.letter.currentVersion).id)/url"), "fetched without an accepted check")
                kit.server.serve(chain: [kit.family.r1, kit.family.r2])
                guard case .accepted = await later.sync.sync(kit.family.summary) else { Issue.record("not accepted again"); return }
                let (ready, directory) = try await fetched(kit.letter.id, kit, later)
                guard case .landed = await keeps.finish(ready, from: directory) else { Issue.record("not kept"); return }
                #expect(kit.files == ["Letter.txt"])
            }
        }

        /*
         * A share's file, kept by the app's own path and cut off with two of its three pieces here. HushOS opened again asks for
         * the third alone; with a newer version in its place, for all of it, and nothing of the old one stays. Fails if what came
         * down goes with the try that was cut off, or is taken for another version's.
         */
        @Test func aKeepCutOffAsksOnlyForTheRestOnceOpenedAgain() async throws {
            let kit = try kit()
            func keep(_ node: NodeView, cutOffAt stop: UInt64? = nil) async throws -> [UInt64] {
                let phone = try await kit.family.phone(kit.server)
                defer { phone.done() }
                let share = SharedWithMeView(id: "share-1", workspaceId: node.workspaceId, role: "editor", keyEpoch: 1, shareEnvelope: "", prevShareEnvelope: nil, prevKeyEpoch: nil,
                                             createdAt: "", granter: .init(id: "eve", name: "Eve", email: "eve@example.com", encryptionPublicKey: ""), node: node)
                try await phone.vault.admitShare(share)
                let item = try await phone.vault.adopt(node, nodeKey: Data(repeating: 7, count: 32), metadata: NodeMetadata(name: "Long.bin", mime: nil, size: nil, modified: nil, attributes: [:]),
                                                       in: node.workspaceId, fromShare: true)
                let asked = OSAllocatedUnfairLock(initialState: [UInt64]())
                let (server, version) = (kit.server, try #require(node.currentVersion).id)
                let object = server.objects[version]
                await phone.vault.setBeforeChunk { index in
                    asked.withLock { $0.append(index) }
                    if index == stop { server.lock.withLock { server.objects[version] = nil } }
                }
                defer { server.lock.withLock { server.objects[version] = object } }
                if stop == nil { try await phone.vault.keepDownloaded(item) } else { await #expect(throws: (any Error).self) { try await phone.vault.keepDownloaded(item) } }
                return asked.withLock { $0 }
            }
            try await Offline.$home.withValue(kit.home) {
                let first = try sealed("Long.bin", KeptStoreTests.long, in: kit.family, server: kit.server)
                kit.server.put(first)
                #expect(Set(try await keep(first, cutOffAt: 2)) == [0, 1, 2])
                #expect(Offline.entries().isEmpty)
                #expect(Set(try await keep(first)) == [2])
                #expect(Offline.entries().first.flatMap(Offline.bytes) == KeptStoreTests.long)

                let newer = Data(KeptStoreTests.long.reversed())
                let second = try sealed("", KeptStoreTests.long, in: kit.family, server: kit.server, over: (first, Data(repeating: 7, count: 32)))
                kit.server.put(second)
                _ = try await keep(second, cutOffAt: 2)
                #expect(Offline.entries().first.flatMap(Offline.bytes) == KeptStoreTests.long, "a newer version cut off took the one that is here")
                let third = try sealed("", newer, in: kit.family, server: kit.server, over: (second, Data(repeating: 7, count: 32)))
                kit.server.put(third)
                #expect(Set(try await keep(third)) == [0, 1, 2])
                #expect(Offline.entries().first.flatMap(Offline.bytes) == newer)
                #expect(kit.files == ["Long.bin"], "something of an earlier version stayed")
            }
        }

        /* This account's own path never takes a family's file, whoever asks; and a file that went fails its keep. */
        @Test func theOwnPathRefusesAFamilysFileAndAFileThatWentFails() async throws {
            let kit = try kit()
            try await on(kit) { phone in
                let item = try #require(await phone.vault.item(kit.letter.ref))
                await #expect(throws: FamilyWriteError.unavailable) { _ = try await phone.vault.planKeep(item) }
                await #expect(throws: FamilyWriteError.unavailable) { try await phone.vault.keepDownloaded(item) }
                let (keep, directory) = try await fetched(kit.letter.id, kit, phone)
                await #expect(throws: (any Error).self) { try await phone.vault.assembleKeep(try #require(keep.plan), from: directory) { true } }
                change(kit, kit.letter.with(trashedAt: "2026-12-01T00:00:00.000Z"))
                try await phone.vault.pullFamily(kit.family.workspaceId)
                guard case .failed = await FamilyKeeps(vault: phone.vault, families: phone.sync).finish(keep, from: directory) else { Issue.record("a trashed file was kept"); return }
                #expect(kit.files.isEmpty && Offline.entries().isEmpty)
            }
        }

        // MARK: Zips

        /* A family's zip on the phone: kept now, sealed, or as an earlier version kept it, readable. */
        private func keptZip(_ kit: Kit, _ phone: FamilyFixture.Phone, sealed isSealed: Bool) async throws -> Offline.Entry {
            let fixture = ArchiveSessionsTests.fixtures.appendingPathComponent("aes.zip")
            if isSealed {
                let zip = try sealed("kept.zip", try Data(contentsOf: fixture), in: kit.family, server: kit.server)
                change(kit, zip)
                try await phone.vault.pullFamily(kit.family.workspaceId)
                try await keep(zip.id, kit, phone)
                let entry = try #require(Offline.entries().first)
                try #require(entry.sealed == true)
                return entry
            }
            let entry = Offline.Entry(id: Self.mine, name: "kept.zip", versionId: Self.theirs, size: 1, mime: nil, keptAt: "2026-12-01T00:00:00Z", workspaceId: kit.family.workspaceId,
                                      folderId: nil, groupId: kit.family.groupId)
            let file = Offline.file(for: entry)
            try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            try FileManager.default.copyItem(at: fixture, to: file)
            Offline.write([entry])
            return entry
        }

        /*
         * A zip kept as a family's opens from its record while the family is refused (its folder let go of),
         * as any kept file does, and closes when what was kept from the family goes.
         */
        @Test(arguments: [false, true], [false, true]) func aKeptFamilyZipOpensThroughARefusalAndClosesWithTheFamilyOrItsFolder(folder: Bool, sealed: Bool) async throws {
            let kit = try kit()
            try await on(kit) { phone in
                try await ArchiveSessions.$account.withValue(UUID().uuidString) {
                    let (group, workspace) = (kit.family.groupId, kit.family.workspaceId)
                    let entry = try await keptZip(kit, phone, sealed: sealed)
                    let archive = try await OpenArchive.openKept(entry)
                    // The same copy opened from its row, as its family's, before a removal only another process knows of.
                    let row = try await OpenArchive.open(kept: try #require(try Offline.keptFile(entry)).0, watchdog: .seconds(30))
                    try row.mark(workspace, node: entry.id, family: true, kept: ArchiveSessions.hold(group, workspace))
                    #expect(archive.serves && row.serves && ArchiveSessions.keptMayLeave(entry))
                    ArchiveSessions.closeFamily([workspace], nodes: [entry.id])
                    #expect(archive.serves, "a refusal closed a kept copy")
                    let again = try await OpenArchive.open(kept: try #require(try Offline.keptFile(entry)).0, watchdog: .seconds(30))
                    try again.mark(workspace, node: entry.id, family: true, kept: ArchiveSessions.hold(group, workspace))
                    try removeElsewhere(kit, folder: folder ? workspace : nil)
                    #expect(!archive.serves, "it read on from a file that is gone")
                    #expect(!again.serves, "one opened from its row read on")
                    #expect(!ArchiveSessions.keptMayLeave(entry))
                    await #expect(throws: (any Error).self) { _ = try await archive.unlock("correct horse battery") }
                }
            }
        }

        /*
         * A zip opened once the removal is noted and before its file is deleted is refused (its handle would read
         * on after), from its record and from its row; and none is opened while another process holds the lists.
         */
        @Test(arguments: [false, true], [false, true]) func aZipOpenedWhileItsRemovalIsPendingIsRefused(folder: Bool, sealed: Bool) async throws {
            let kit = try kit()
            try await on(kit) { phone in
                let (group, workspace) = (kit.family.groupId, kit.family.workspaceId)
                let entry = try await keptZip(kit, phone, sealed: sealed)
                try await locked {
                    await #expect(throws: ArchiveFailure.self) { _ = try await OpenArchive.openKept(entry) }
                }
                try Offline.begin(group, folder: folder ? workspace : nil, for: try #require(Auth.testSession))
                #expect(Offline.isHere(entry))
                await #expect(throws: ArchiveFailure.self) { _ = try await OpenArchive.openKept(entry) }
                #expect(throws: Offline.KeepEnded.self) { _ = try Offline.keptFile(entry) }
                #expect(!ArchiveSessions.keptMayLeave(entry))
            }
        }

        // MARK: Photos

        /* A family's photo with a place in it, kept on the phone as the family's, and its row. */
        private func keptPhoto(_ kit: Kit, sealed isSealed: Bool, _ body: @escaping (FamilyFixture.Phone, Opened) async throws -> Void) async throws {
            let camera = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
                .appendingPathComponent("../../../../../../../e2e/fixtures/images/edit/details/camera.jpg").standardizedFileURL
            let photo = try sealed("camera.jpg", try Data(contentsOf: camera), in: kit.family, server: kit.server)
            kit.server.put(photo)
            try await on(kit) { phone in
                let row = try #require(await phone.vault.item(photo.ref))
                if isSealed { try await keep(photo.id, kit, phone) } else {
                    // As an earlier version kept it.
                    try Offline.keepEarly(Offline.early(row, family: kit.family.groupId), try Data(contentsOf: camera))
                }
                try #require(Offline.isSealed(row, family: kit.family.groupId) == isSealed)
                try #require((Offline.localCopy(of: row, family: kit.family.groupId) == nil) == isSealed)
                try await ArchiveSessions.$account.withValue(UUID().uuidString) { try await body(phone, row) }
            }
        }

        /* With no server at all. Fails if a family's photo is only ever read from the store. */
        @Test(arguments: [false, true]) func aKeptFamilyPhotosDetailsAreReadOffline(sealed: Bool) async throws {
            let kit = try kit()
            try await keptPhoto(kit, sealed: sealed) { phone, row in
                FamilyServer.current = nil
                defer { FamilyServer.current = kit.server }
                let hold = try await PhotoHold(row, vault: phone.vault)
                let info = try await phone.vault.photoInfo(of: row, under: hold)
                #expect(info.width == 192 && info.place == .at(latitudeE6: 51_507_361, longitudeE6: -127_500))
                try hold.stands()
            }
        }

        /*
         * What was kept from the family, or from its folder, goes while the photo is read (its file is already open, and reads
         * on), once it is read and before it is shown, and while it is shown: found by another process, which tells this
         * one's screens nothing, and then by this one, which does. Fails if the details outlive the copy they came from.
         */
        @Test(arguments: [false, true], [false, true]) func aKeptFamilyPhotosDetailsGoWithTheFamilyOrItsFolder(folder: Bool, sealed: Bool) async throws {
            let kit = try kit()
            try await keptPhoto(kit, sealed: sealed) { phone, row in
                let gone = FamilyFailure(message: FamilyWords.openAgain)
                let reading = try await PhotoHold(row, vault: phone.vault)
                let shown = try await PhotoHold(row, vault: phone.vault)
                #expect(try await phone.vault.photoInfo(of: row, under: shown).width == 192)
                let heard = OSAllocatedUnfairLock(initialState: 0)
                let listening = NotificationCenter.default.addObserver(forName: ArchiveSessions.familyClosed, object: nil, queue: nil) { note in
                    if note.userInfo?["archive"] as? UUID == shown.identity { heard.withLock { $0 += 1 } }
                }
                defer { NotificationCenter.default.removeObserver(listening) }
                try removeElsewhere(kit, folder: folder ? kit.family.workspaceId : nil)
                await #expect(throws: gone) { try await phone.vault.photoInfo(of: row, under: reading) }
                #expect(throws: gone) { try shown.stands() }
                await phone.vault.finishKeptRemovals()
                for _ in 0 ..< 15_000 where heard.withLock({ $0 }) == 0 { try await Task.sleep(for: .milliseconds(20)) }
                #expect(heard.withLock { $0 } == 1, "its screen isn’t told")
                // Its copy gone, a new look is the store's to answer, or nobody's.
                FamilyServer.current = nil
                defer { FamilyServer.current = kit.server }
                await #expect(throws: (any Error).self) { try await phone.vault.photoInfo(of: row, under: PhotoHold(row, vault: phone.vault)) }
            }
        }

        // MARK: What may delete a kept copy

        /*
         * Accepted, then the families' list doesn't load, or no longer names the family and its question gets no
         * answer: the folder's feed isn't heard until a check ends accepted. Fails if either leaves the acceptance.
         */
        @Test(arguments: [false, true]) func aFeedIsNotHeardOnceTheFamiliesListFailed(unlisted: Bool) async throws {
            let kit = try kit()
            try await on(kit) { phone in
                try await keepBoth(kit, phone)
                if unlisted { (kit.server.listed, kit.server.rostersFail) = (false, true) } else { kit.server.groupsFail = true }
                _ = try? await phone.sync.listReconciling()
                change(kit, kit.family.photo.with(trashedAt: "2026-12-01T00:00:00.000Z"))
                #expect(await !phone.sync.followKept(kit.family.groupId, pulling: true).changed)
                #expect(kit.files == ["Beach.jpg", "Letter.txt"])
                (kit.server.listed, kit.server.rostersFail, kit.server.groupsFail) = (true, false, false)
                guard case .accepted = await phone.sync.sync(kit.family.summary) else { Issue.record("not accepted again"); return }
                #expect(await phone.sync.followKept(kit.family.groupId, pulling: true).changed)
                #expect(kit.files == ["Letter.txt"])
            }
        }

        /*
         * Route 25 leaves the folder out, and the same check then ends in a fork (its settings pin names another
         * history): nothing kept from the folder goes. Fails if the folder's copies go as the listing is read.
         */
        @Test func aFolderLeftOutOfACheckThatEndsRefusedKeepsItsCopies() async throws {
            let kit = try kit()
            let other = try kit.family.pin(through: [kit.family.r1, kit.family.r2, kit.family.r3Fork])
            try await on(kit) { phone in
                try await keepBoth(kit, phone)
                kit.server.serve(chain: [kit.family.r1, kit.family.r2, kit.family.r3])
                kit.server.areaListed = false
                let server = kit.server
                server.beforePut = { try? server.storeSettings(pin: other) }
                guard case .fork = await phone.sync.sync(kit.family.summary) else { Issue.record("the check wasn't refused"); return }
                #expect(Offline.entries().count == 2 && Offline.keptFolders().count == 1)
                #expect(kit.files == ["Beach.jpg", "Letter.txt"])
                #expect(Offline.families().going.isEmpty)
            }
        }

        /*
         * Accepted, then a check that gets no answer, while the folder's feed says a kept file was deleted:
         * heard only once a check ends accepted again. Fails if an older acceptance is enough.
         */
        @Test func aFeedIsNotHeardAfterACheckWithNoAnswer() async throws {
            let kit = try kit()
            try await on(kit) { phone in
                try await keepBoth(kit, phone)
                kit.server.rostersFail = true
                guard case .failed = await phone.sync.sync(kit.family.summary) else { Issue.record("accepted without an answer"); return }
                kit.server.lock.withLock { kit.server.tree[kit.family.photo.id] = nil; kit.server.rotations.tombstones = [(kit.family.photo.id, 50)] }
                #expect(await !phone.sync.followKept(kit.family.groupId, pulling: true).changed)
                #expect(kit.files == ["Beach.jpg", "Letter.txt"])
                kit.server.rostersFail = false
                guard case .accepted = await phone.sync.sync(kit.family.summary) else { Issue.record("not accepted again"); return }
                #expect(await phone.sync.followKept(kit.family.groupId, pulling: true).changed)
                #expect(kit.files == ["Letter.txt"])
            }
        }

        /*
         * Route 2 says accepted (not let in yet) and this phone has no record of the family, which it was in: a
         * list read before the join, or a lost record. The server still serves the member list, so nothing goes;
         * its not-member for the family does it, and is a removal like any other, one that couldn't finish too. Fails if
         * the summary is taken for a removal, or if the screens aren't told of the real one: an editor would stay open.
         */
        @Test func aWaitingSummaryWithoutARecordIsNoRemoval() async throws {
            let kit = try kit()
            try await on(kit) { phone in
                try await keepBoth(kit, phone)
                phone.records.delete(userId: kit.family.member.userId, groupId: kit.family.groupId)
                let waiting = GroupSummary(id: kit.family.groupId, kind: "family", name: "Lindqvist family", roles: [], state: "accepted", rosterVersion: 2, groupKeyVersion: 1)
                #expect(await phone.sync.sync(waiting) == .waiting)
                #expect(kit.files == ["Beach.jpg", "Letter.txt"] && Offline.entries().count == 2)
                #expect(Offline.takeRemovals().isEmpty)
                kit.server.notMember = true
                try await locked {
                    let found = await phone.sync.syncRevised(waiting)
                    #expect(found.cause == .removal && phone.vault.familyEnded(kit.family.workspaceId, since: 0) && kit.files == ["Beach.jpg", "Letter.txt"])
                }
                #expect(await phone.sync.sync(waiting) == .wiped)
                #expect(kit.files.isEmpty && Offline.entries().isEmpty)
            }
        }

        /*
         * The feed starts over and leaves a kept file out, and another comes back as trashed but sealed under a key
         * this phone doesn't hold: the first is asked about by itself and is still there, the second says nothing
         * until it opens. Then the server says the first is gone. Fails if either is taken for a deletion.
         */
        @Test func aRowARefillLeftOutOrThatDidntOpenIsNoDeletion() async throws {
            let kit = try kit()
            try await on(kit) { phone in
                try await keepBoth(kit, phone)
                kit.server.lock.withLock { kit.server.rotations.resync = true; kit.server.rotations.unlisted = [kit.family.photo.id] }
                change(kit, kit.letter.with(keyEpoch: 9, keyEnvelope: base64urlEncode(bytes: Data(repeating: 1, count: 72)), trashedAt: "2026-12-01T00:00:00.000Z"))
                #expect(await !phone.sync.followKept(kit.family.groupId, pulling: true).changed)
                #expect(kit.files == ["Beach.jpg", "Letter.txt"])
                #expect(await phone.vault.item(kit.family.photo.ref) == nil, "the refill left nothing out: not the case tested")
                kit.server.lock.withLock { kit.server.tree[kit.family.photo.id] = nil; kit.server.rotations.tombstones = [(kit.family.photo.id, 90)] }
                #expect(await phone.sync.followKept(kit.family.groupId, pulling: true).changed)
                #expect(kit.files == ["Letter.txt"])
            }
        }

        // MARK: The journal and its lock

        /*
         * Another process holds the lists when the server says not-member: the family isn't let go of and nothing is
         * touched, the core still holding it, and the next check removes it all. Fails if the wipe goes on without
         * the lock, or lets go of the family before the removal is noted.
         */
        @Test func withoutTheLockNothingOfTheFamilyIsLetGoOfYet() async throws {
            let kit = try kit()
            try await on(kit) { phone in
                try await keepBoth(kit, phone)
                kit.server.notMember = true
                try await locked {
                    guard case .failed = await phone.sync.sync(kit.family.summary) else { Issue.record("wiped without the lock"); return }
                    #expect(kit.files == ["Beach.jpg", "Letter.txt"] && Offline.entries().count == 2)
                    #expect(phone.records.read(userId: kit.family.member.userId, groupId: kit.family.groupId) != nil)
                    #expect(phone.vault.areaLedger.isArea(workspaceId: kit.family.workspaceId), "the core let go before the removal was noted")
                }
                #expect(await phone.sync.sync(kit.family.summary) == .wiped)
                #expect(kit.files.isEmpty && Offline.allEntries().isEmpty && Offline.allFolders().isEmpty)
            }
        }

        /* Noted, and then the lock is someone else's: off every list, no copy recorded, and finished at the next look, offline too. */
        @Test func aNotedRemovalThatCantHaveTheLockIsFinishedLater() async throws {
            let kit = try kit()
            try await on(kit) { phone in
                try await keepBoth(kit, phone)
                let session = try #require(Auth.testSession)
                try Offline.begin(kit.family.groupId, for: session)
                try await locked { _ = Offline.finishRemovals(for: session) }
                #expect(kit.files == ["Beach.jpg", "Letter.txt"], "deleted without the lock")
                #expect(Offline.entries().isEmpty && Offline.families().going.count == 1)
                #expect(throws: Offline.KeepLater.self) {
                    try Offline.stillKept(Offline.KeptID(id: kit.family.photo.id, workspaceId: kit.family.workspaceId, family: kit.family.groupId),
                                          mark: Offline.mark(family: kit.family.groupId, workspace: kit.family.workspaceId), for: session)
                }
                kit.server.rostersFail = true
                _ = await phone.sync.followKept(kit.family.groupId)
                #expect(kit.files.isEmpty && Offline.allEntries().isEmpty && Offline.families().going.isEmpty)
            }
        }

        /* A file that can't be deleted keeps its record, so it is never on the phone with nothing that names it. */
        @Test func aCopyThatCouldntBeDeletedIsStillListed() async throws {
            let kit = try kit()
            try await on(kit) { phone in
                try await keep(kit.family.photo.id, kit, phone)
                let entry = try #require(Offline.entries().first)
                let version = KeptStore(userId: "").folder(try #require(KeptPlace(entry))).path
                try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: version)
                Offline.forget(entry.keptID)
                #expect(Offline.entries() == [entry], "its bytes are there and nothing names them")
                try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: version)
                Offline.forget(entry.keptID)
                #expect(Offline.entries().isEmpty && kit.files.isEmpty)
            }
        }

        /*
         * The last account's process hears not-member late, when another account is signed in and kept a file of
         * the same family: it takes nothing. Nor does this account finish a removal the last one noted. Fails if the
         * removal is bound to the process that heard it alone.
         */
        @Test func aLateRemovalOfTheLastAccountTakesNothingOfTheNext() async throws {
            let kit = try kit()
            try await on(kit) { phone in
                try await keepBoth(kit, phone)
                let last = try #require(Auth.testSession)
                let next = SharedKeychain.Session(origin: last.origin, token: "t2", userId: UUID().uuidString.lowercased())
                Auth.testSession = next
                defer { Auth.testSession = last }
                try await phone.sync.wipe(kit.family.groupId)
                #expect(kit.files == ["Beach.jpg", "Letter.txt"] && Offline.entries().count == 2 && Offline.keptFolders().count == 1)
                #expect(throws: Offline.KeepEnded.self) { try Offline.begin(kit.family.groupId, for: last) }
                Auth.testSession = last
                try Offline.begin(kit.family.groupId, for: last)
                Auth.testSession = next
                #expect(Offline.finishRemovals(for: next).isEmpty)
                #expect(kit.files == ["Beach.jpg", "Letter.txt"])
            }
        }

        /*
         * What has come down so far sits in the family's own folder, so a removal takes it wherever it was stopped, and
         * none is begun under the old mark after one. Fails if it is staged outside what a removal deletes.
         */
        @Test(arguments: [false, true]) func anUnfinishedCopyGoesWithTheFamilyOrItsFolder(folder: Bool) async throws {
            let kit = try kit()
            try await on(kit) { phone in
                let at = Offline.KeptID(id: kit.family.photo.id, workspaceId: kit.family.workspaceId, family: kit.family.groupId)
                let mark = Offline.mark(family: kit.family.groupId, workspace: kit.family.workspaceId)
                let session = try #require(Auth.testSession)
                try Offline.stillKept(at, mark: mark, for: session)
                let item = try #require(await phone.vault.item(kit.family.photo.ref))
                let content = try await phone.vault.openVersion(item).content
                let staged = try KeptStore(userId: session.userId).partial(try #require(KeptPlace(item, family: kit.family.groupId)), content)
                try Data("half of it".utf8).write(to: staged)
                #expect(kit.files.count == 1)
                try removeElsewhere(kit, folder: folder ? kit.family.workspaceId : nil)
                #expect(kit.files.isEmpty && !FileManager.default.fileExists(atPath: staged.path))
                #expect(throws: Offline.KeepEnded.self) { try Offline.stillKept(at, mark: mark, for: session) }
                // The queue's own folder never holds any of it.
                let (keep, directory) = try await fetched(kit.family.photo.id, kit, phone)
                try Data("not a chunk".utf8).write(to: directory.appendingPathComponent("chunk-0"))
                guard case .failed = await FamilyKeeps(vault: phone.vault, families: phone.sync).finish(keep, from: directory) else { Issue.record("kept from a damaged chunk"); return }
                #expect(try FileManager.default.contentsOfDirectory(atPath: directory.path).allSatisfy { $0.hasPrefix("chunk-") } && kit.files.isEmpty)
            }
        }

        // MARK: Names and places

        /* An id that isn't one, where a path is built: nothing is found, kept or deleted outside the thing's own folder. */
        @Test(arguments: ["..", "../../other", "", "a/b", "/etc"]) func anIdThatIsNoIdIsNoPath(id: String) throws {
            let home = FileManager.default.temporaryDirectory.appendingPathComponent("kept-\(UUID().uuidString)", isDirectory: true)
            try Offline.$home.withValue(home) {
                let offline = home.appendingPathComponent("offline")
                let other = offline.appendingPathComponent("other.txt")
                try FileManager.default.createDirectory(at: offline, withIntermediateDirectories: true)
                try Data("mine".utf8).write(to: other)
                func item(_ node: String, _ version: String, _ workspace: String) -> Opened {
                    Opened(node: NodeView(id: node, workspaceId: workspace, parentId: "p", kind: "file", keyEpoch: 1, parentKeyEpoch: 1, keyEnvelope: "", metadataVersion: 1, metadataEnvelope: "",
                                          currentVersion: VersionView(id: version, objectId: "o", contentKeyEnvelope: "", status: "ready", contentSuite: 1, chunkCount: 1, contentNonce: "",
                                                                      plaintextSize: "3", ciphertextSize: "3", readyAt: nil), trashedAt: nil, changeSeq: 1, createdAt: nil, updatedAt: nil),
                           metadata: NodeMetadata(name: "other.txt", mime: nil, size: 3, modified: nil, attributes: [:]), nodeKey: nil)
                }
                for (node, version, workspace) in [(id, Self.mine, Self.mine), (Self.mine, id, Self.mine), (Self.mine, Self.mine, id)] {
                    #expect(KeptPlace(item(node, version, workspace), family: Self.theirs) == nil && KeptPlace(item(node, version, workspace), family: nil) == nil)
                }
                let entry = Offline.Entry(id: id, name: "other.txt", versionId: id, size: 3, mime: nil, keptAt: "2026-12-03T00:00:00Z", workspaceId: id, groupId: id)
                #expect(!Offline.file(for: entry).pathComponents.contains("..") && !FileManager.default.fileExists(atPath: Offline.file(for: entry).path))
                Offline.write([entry])
                Offline.forget(entry)
                #expect(Offline.entries().isEmpty)
                #expect(FileManager.default.fileExists(atPath: other.path))
            }
        }

        /*
         * The same folder and file kept as the family's and, before a proof, through a share: two things. The
         * share's never replaces the family's record, removing one leaves the other, and the family's removal
         * takes its own folder's name with it. Fails if a record is found by node id alone.
         */
        @Test func aShareOfTheSameNodeIsAnotherKeptThing() async throws {
            let kit = try kit()
            try await on(kit) { phone in
                try await keepBoth(kit, phone)
                let docs = try #require(await phone.vault.item(kit.family.docs.ref))
                let photo = try #require(await phone.vault.item(kit.family.photo.ref))
                let (familys, shares) = (Offline.KeptID(photo, family: kit.family.groupId), Offline.KeptID(photo, family: nil))
                #expect(!Offline.isKept(shares) && !Offline.isFolderKept(Offline.KeptID(docs, family: nil)))
                Offline.rememberFolder(docs)
                try Offline.listEarly(photo, folder: docs.id)
                #expect(Offline.keptFolders().count == 2)
                #expect(Offline.keptBy(familys) == nil && Offline.keptBy(shares)?.groupId == nil)
                Offline.forgetFolder(Offline.KeptID(docs, family: nil))
                #expect(Offline.isFolderKept(docsID(kit)) && Offline.isKept(familys) && !Offline.isKept(shares))
                #expect(kit.files == ["Beach.jpg", "Letter.txt"])
                Offline.rememberFolder(docs)
                try Offline.listEarly(photo)
                kit.server.notMember = true
                #expect(await phone.sync.sync(kit.family.summary) == .wiped)
                #expect(Offline.allFolders().allSatisfy { $0.groupId == nil } && Offline.allEntries().allSatisfy { $0.groupId == nil })
                #expect(kit.files.isEmpty)
            }
        }

        /* Queued with its folder, then moved out of it, or the folder no longer kept, before its copy is made: it is for nobody. */
        @Test(arguments: [true, false]) func aFileThatLeftItsKeptFolderBeforeItLandedIsntKept(moved: Bool) async throws {
            let kit = try kit()
            try await on(kit) { phone in
                let docs = try #require(await phone.vault.item(kit.family.docs.ref))
                Offline.rememberFolder(docs, family: kit.family.groupId)
                let (keep, directory) = try await fetched(kit.letter.id, kit, phone, folder: docs.id)
                if moved {
                    let key = try nodeWrap(ctx: NodeKeyContext(workspaceId: kit.family.workspaceId, nodeId: kit.letter.id, parentId: kit.family.rootId, parentKeyEpoch: 1, keyEpoch: 1),
                                           parentKey: kit.family.rootKey, nodeKey: Data(repeating: 7, count: 32))
                    change(kit, kit.letter.with(parentId: kit.family.rootId, parentKeyEpoch: 1, keyEnvelope: base64urlEncode(bytes: key)))
                    try await phone.vault.pullFamily(kit.family.workspaceId)
                } else {
                    Offline.forgetFolder(docsID(kit))
                }
                guard case .ended = await FamilyKeeps(vault: phone.vault, families: phone.sync).finish(keep, from: directory) else { Issue.record("kept with a folder it isn't in"); return }
                #expect(kit.files.isEmpty && Offline.entries().isEmpty)
            }
        }

        /*
         * The Files extension hears not-member while the leave sent from this phone has no answer yet: nothing is said,
         * since whoever left was told. A leave the server refuses leaves the next removal to be said. Fails if the
         * leave is noted only after its answer.
         */
        @Test func aLeaveAnotherProcessHearsOfFirstIsNotSaidAsARemoval() async throws {
            let kit = try kit()
            try await on(kit) { phone in
                try await keepBoth(kit, phone)
                kit.server.rotations.leaveRefusal = (409, ["code": "organizer", "message": "Make someone else the organizer first."])
                guard case .refused = try await phone.sync.leave(kit.family.groupId, endsLapsed: []) else { Issue.record("not refused"); return }
                #expect(Offline.families().left.isEmpty, "a refused leave hushes a later removal")
                kit.server.rotations.leaveRefusal = nil
                kit.server.lock.withLock { kit.server.holds = { $0.url?.path.hasSuffix("/leave") == true } }
                let leaving = Task { try await phone.sync.leave(kit.family.groupId, endsLapsed: []) }
                #expect(await kit.server.arrived())
                try removeElsewhere(kit)
                kit.server.heldRelease.signal()
                guard case .left = try await leaving.value else { Issue.record("not left"); return }
                #expect(kit.files.isEmpty && Offline.takeRemovals().isEmpty)
            }
        }
    }
}
