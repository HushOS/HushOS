import Foundation
import Testing
@testable import HushOSKit

/*
 * An upload into somebody else's shared folder, sent by the app itself: its file may be the only copy of a photo or a scan, and
 * has to be there after any stop, until it is uploaded, given up or signed out from.
 */
struct SharedUploadTests {
    private let files = FileManager.default
    private let anna = AccountOwner(userId: "anna-\(UUID().uuidString)", origin: "https://hushos.test"), ben = AccountOwner(userId: "ben", origin: "https://hushos.test")
    private let base = FileManager.default.temporaryDirectory.appendingPathComponent("shared-\(UUID().uuidString)", isDirectory: true)
    private var group: URL { base.appendingPathComponent("group", isDirectory: true) }
    private var root: URL { group.appendingPathComponent("transfers", isDirectory: true) }
    private var temporary: URL { base.appendingPathComponent("tmp", isDirectory: true) }

    /* A picked file as the picker leaves it: in a folder of its own among the temporary ones. */
    private func picked(_ words: String) throws -> URL {
        let folder = temporary.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try files.createDirectory(at: folder, withIntermediateDirectories: true)
        let file = folder.appendingPathComponent("Scan.pdf")
        try Data(words.utf8).write(to: file)
        return file
    }

    private func note(_ owner: AccountOwner, live: Bool = false, at: Date = Date()) -> SharedUpload {
        let halves = PhotoHalf.both()
        return SharedUpload(owner: owner, folderId: "f", workspaceId: "w", file: .init(name: "Scan.pdf", mime: "application/pdf", replaced: .init(id: "old", versionId: "v1"), half: live ? halves.picture : nil),
                            video: live ? .init(name: "Scan.mov", mime: "video/quicktime", replaced: nil, half: halves.video) : nil, videoLeft: false, addedAt: at)
    }

    /*
     * Uploads into somebody's folder stop with the drive. Fails if a lock takes a file that only waits for the unlock, if one nothing
     * would find again stays on the phone without a word, or if the end of the session leaves either.
     */
    @Test func aLockLeavesWhatIsFoundAgain() throws {
        let noted = note(anna, live: true).keep(try picked("picture"), video: try picked("video"), in: root), asked = try picked("not answered yet")
        let copies = [noted.file, try #require(noted.video)]
        #expect(!SharedUpload.stopped(copies, locked: true), "nothing to tell of")
        #expect(SharedUpload.stopped(copies + [asked], locked: true))
        #expect(!files.fileExists(atPath: asked.path))
        #expect(SharedUpload.kept(of: anna, in: root).map { [$0.file, $0.video].map { $0?.lastPathComponent } } == [copies.map(\.lastPathComponent)])
        #expect(SharedUpload.stopped(copies, locked: false))
        #expect(SharedUpload.kept(of: anna, in: root).isEmpty && !files.fileExists(atPath: noted.file.path))
    }

    /*
     * The app locks, and the disk refuses to keep a scan. Fails if it goes, or isn't found at the unlock, for whom it was made and nobody
     * else; or if one that was sent since comes back.
     */
    @Test func whatTheDiskRefusesIsFoundAtTheUnlock() throws {
        try files.createDirectory(at: group, withIntermediateDirectories: true)
        try Data().write(to: root)
        let me = AccountOwner(userId: UUID().uuidString, origin: "https://hushos.test"), other = AccountOwner(userId: UUID().uuidString, origin: "https://hushos.test")
        let scan = try picked("the only copy"), made = note(me)
        #expect(made.keep(scan, video: nil, in: root).file == scan)
        #expect(!SharedUpload.stopped([scan], locked: true))
        #expect(SharedUpload.kept(of: other, in: root).isEmpty)
        let found = SharedUpload.kept(of: me, in: root)
        #expect(found.map(\.note) == [made] && found.map(\.file) == [scan])
        #expect(try String(contentsOf: scan, encoding: .utf8) == "the only copy")
        SharedUpload.drop(scan)
        #expect(SharedUpload.kept(of: me, in: root).isEmpty)
    }

    @Test func theFileOutlastsAStopAndEverySweepOfAStart() throws {
        let now = Date(), first = note(anna, at: now.addingTimeInterval(-60)), second = note(anna, at: now)
        _ = second.keep(try picked("later"), video: nil, in: root)
        _ = first.keep(try picked("the only copy"), video: nil, in: root)

        TemporaryCopies.sweep(in: temporary, launched: true)
        // Days later: the update took its time.
        ShareHandoff.sweepOrphans(keeping: [], now: now.addingTimeInterval(3 * 86400), in: root, running: { _ in false })

        let kept = SharedUpload.kept(of: anna, in: root)
        #expect(kept.map(\.note) == [first, second], "an upload into somebody's folder was forgotten, or its order")
        #expect(try kept.map { try String(contentsOf: try #require($0.file), encoding: .utf8) } == ["the only copy", "later"])
    }

    @Test func nobodyElseGetsItAndASignOutTakesIt() throws {
        let moved = note(anna).keep(try picked("Anna's"), video: nil, in: root)
        AccountStore(root: group, temporary: temporary).wipe()
        #expect(!files.fileExists(atPath: moved.file.path), "a sign-out left the file on the phone")

        let left = note(anna).keep(try picked("Anna's"), video: nil, in: root)
        #expect(SharedUpload.kept(of: ben, in: root).isEmpty)
        #expect(!files.fileExists(atPath: left.file.path), "another account's file stayed")
    }

    /* A Live Photo stopped once its picture was there: sent again whole, the picture would be in the folder twice. */
    @Test func onlyWhatIsNotThereYetComesBack() throws {
        let moved = note(anna, live: true).keep(try picked("picture"), video: try picked("video"), in: root)
        let video = try #require(moved.video)
        #expect(SharedUpload.kept(of: anna, in: root).map { [$0.file, $0.video].compactMap { $0?.lastPathComponent } } == [["content", "video"]])
        SharedUpload.drop(moved.file)
        let left = try #require(SharedUpload.kept(of: anna, in: root).first)
        #expect(left.file == nil && left.video?.lastPathComponent == video.lastPathComponent)
        SharedUpload.drop(video)
        #expect(try files.contentsOfDirectory(atPath: root.path).isEmpty, "the note of an upload that is there stayed, with its name")
    }

    /* Stopped while the server was asked to put it there: it may be there, and Retry would make it two without a word. */
    @Test func aStopBeforeTheServersAnswerLeavesItOpen() throws {
        let file = note(anna).keep(try picked("scan"), video: nil, in: root).file
        #expect(!SharedUpload.isUnsure(file))
        try SharedUpload.asking(file)
        #expect(SharedUpload.isUnsure(try #require(SharedUpload.kept(of: anna, in: root).first?.file)))
        SharedUpload.answered(file)
        #expect(!SharedUpload.isUnsure(file), "an upload the server refused was said to be there, maybe")
    }

    /* A phone too full for one half: the note would have named two, and the next start found one, gone up without the other. */
    @Test(arguments: [true, false]) func aLivePhotoMovesWholeOrStaysWhereItIs(pictureMissing: Bool) throws {
        let (picture, video) = (try picked("picture"), try picked("video"))
        try files.removeItem(at: pictureMissing ? picture : video)
        let kept = note(anna, live: true).keep(picture, video: video, in: root)
        #expect(kept.file == picture && kept.video == video)
        #expect(files.fileExists(atPath: (pictureMissing ? video : picture).path), "the half that could be moved is gone from where it was")
        #expect(try files.contentsOfDirectory(atPath: root.path).isEmpty)
    }

    /* The app stops between the two moves: a video alone would be taken for one whose picture is there. Fails if a start finds it, or if it stays for good. */
    @Test func aStopHalfwayIntoPlaceIsNoUpload() throws {
        let (picture, video) = (try picked("picture"), try picked("video"))
        let kept = note(anna, live: true).keep(picture, video: video, in: root) {
            #expect(SharedUpload.kept(of: anna, in: root).isEmpty)
            #expect((try? files.contentsOfDirectory(atPath: root.path).count) == 1)
            ShareHandoff.sweepOrphans(keeping: [], now: Date(), in: root)
            #expect((try? files.contentsOfDirectory(atPath: root.path).count) == 1, "swept while it is filled")
            try? files.copyItem(at: root.appendingPathComponent((try? files.contentsOfDirectory(atPath: root.path).first) ?? ""),
                                to: root.appendingPathComponent(UUID().uuidString + ".placing"))
        }
        // The copy is what a stop there would have left.
        let found = SharedUpload.kept(of: anna, in: root)
        // By name: a listing says /private/var where the temporary folder says /var.
        func names(_ urls: [URL?]) -> [[String]] { urls.map { $0?.pathComponents.suffix(2) ?? [] } }
        #expect(names(found.flatMap { [$0.file, $0.video] }) == names([kept.file, kept.video]))
        ShareHandoff.sweepOrphans(keeping: [], now: Date().addingTimeInterval(3 * 86400), in: root)
        #expect(try files.contentsOfDirectory(atPath: root.path) == [kept.file.deletingLastPathComponent().lastPathComponent])
    }

    /*
     * Where files are being added, by the screen. Fails if a list drawn of another drive's folder of the same id is taken for
     * the one that was opened, if Files needs its drive known first, or if a drive nobody can name yet is guessed.
     */
    @Test func theScreenSaysWhereFilesGo() {
        func row(_ drive: String) -> Opened {
            Opened(node: NodeView(id: "f", workspaceId: drive, parentId: "p", kind: "folder", keyEpoch: 1, parentKeyEpoch: 1, keyEnvelope: "", metadataVersion: 1, metadataEnvelope: "",
                                  currentVersion: nil, trashedAt: nil, changeSeq: 1, createdAt: nil, updatedAt: nil), metadata: NodeMetadata(name: "Trips", mime: nil, size: nil, modified: nil, attributes: [:]), nodeKey: Data())
        }
        func place(_ folder: String = "f", opened: String? = nil, drawn: String? = nil, mine: String? = "Mine") -> UploadPlace? {
            UploadPlace(folder, root: "root", opened: opened.map(row), drawn: drawn, mine: mine) { $0 == "ours" ? "family" : nil }
        }
        #expect(place("root", mine: nil) == .own)
        // Sam's folder has the id of the own drive's top one.
        #expect(place("root", opened: "sams") == .shared(workspaceId: "sams"))
        #expect(place(opened: "sams", drawn: "mine") == .shared(workspaceId: "sams"))
        #expect(place(opened: "mine", drawn: "sams") == .own)
        #expect(place(drawn: "MINE") == .own)
        #expect(place(drawn: "Ours") == .family(.init(groupId: "family", workspaceId: "ours")))
        #expect(place() == nil && place(opened: "sams", mine: nil) == nil)
    }

    /* Which names a pick is compared with. Fails if what is drawn by the folder's id is taken where it is another drive's, or says nothing. */
    @Test func namesComeFromTheFolderFilesGoInto() throws {
        let server = try FakeDrive(), f = try #require(server.nodes[server.f])
        let drawn = [Opened(node: f, metadata: NodeMetadata(name: "f.txt", mime: nil, size: nil, modified: nil, attributes: [:]), nodeKey: Data())]
        #expect(UploadPlace.own.rows(drawn, mine: server.workspace.uppercased())?.map(\.id) == [server.f])
        #expect(UploadPlace.shared(workspaceId: "sams").rows(drawn, mine: server.workspace) == nil)
        #expect(UploadPlace.own.rows([], mine: server.workspace) == nil && UploadPlace.own.rows(nil, mine: server.workspace) == nil)
        #expect(UploadPlace.shared(workspaceId: nil).rows(drawn, mine: server.workspace)?.count == 1)
    }

    /* The sign-out question. Fails if a note that is there and says nothing is taken for no file. */
    @Test(arguments: ["shared.json", "handoff.json"]) func anUnreadNoteIsNotNothingToLose(_ name: String) throws {
        let folder = note(anna).keep(try picked("scan"), video: nil, in: root).file.deletingLastPathComponent()
        #expect(ShareHandoff.unsent(of: anna, queued: [], in: root) == 0, "the store counts these itself")
        let damaged = folder.appendingPathComponent(name)
        try Data("{".utf8).write(to: damaged)
        #expect(ShareHandoff.unsent(of: anna, queued: [], in: root) == nil)
        try files.setAttributes([.posixPermissions: 0o000], ofItemAtPath: damaged.path)
        #expect(ShareHandoff.unsent(of: anna, queued: [], in: root) == nil)
    }
}

extension OnFakeDrive {
    /* Those uploads on their way: where they go, what they go over, and what is still on the phone at each step. */
    @Suite(.serialized) struct SharedUploadSendTests {
        private let fixtures = AttributesTests()
        private let root = FileManager.default.temporaryDirectory.appendingPathComponent("shared-send-\(UUID().uuidString)", isDirectory: true)

        private func kept(in folder: String, of drive: String, over replaced: SharedUpload.Replaced? = nil, live: Bool = false) throws -> (file: URL, video: URL?) {
            let owner = AccountOwner(userId: "anna", origin: "https://drive.test"), halves = PhotoHalf.both()
            let note = SharedUpload(owner: owner, folderId: folder, workspaceId: drive, file: .init(name: "Scan.pdf", mime: nil, replaced: replaced, half: live ? halves.picture : nil),
                                    video: live ? .init(name: "Scan.mov", mime: nil, replaced: nil, half: halves.video) : nil, videoLeft: false)
            return note.keep(try fixtures.file(), video: live ? try fixtures.file() : nil, in: root)
        }

        /* A folder of Sam's with the id of one of this person's own, opened here. */
        private func hold(_ id: String, of sam: String, in vault: Vault) async throws {
            let key = try randomBytes(length: 32), parent = UUID().uuidString.lowercased()
            let metadata = NodeMetadata(name: "Trips", mime: nil, size: nil, modified: nil, attributes: [:])
            let sealed = try metadataSeal(ctx: MetadataContext(workspaceId: sam, nodeId: id, metadataVersion: 1), nodeKey: key, metadata: metadata)
            let wrapped = try nodeWrap(ctx: NodeKeyContext(workspaceId: sam, nodeId: id, parentId: parent, parentKeyEpoch: 1, keyEpoch: 1), parentKey: try randomBytes(length: 32), nodeKey: key)
            _ = try await vault.adopt(NodeView(id: id, workspaceId: sam, parentId: parent, kind: "folder", keyEpoch: 1, parentKeyEpoch: 1, keyEnvelope: base64urlEncode(bytes: wrapped),
                                               metadataVersion: 1, metadataEnvelope: base64urlEncode(bytes: sealed), currentVersion: nil, trashedAt: nil, changeSeq: 1, createdAt: nil, updatedAt: nil),
                                      nodeKey: key, metadata: metadata, in: sam)
        }

        /* Fails if a file for Sam's folder goes to this person's own of the same id, whether Sam's is open here or not. */
        @Test(arguments: [true, false]) func aFileGoesToTheDriveItWasPickedForAndNoOther(open: Bool) async throws {
            let server = try FakeDrive(), vault = try await fixtures.readyVault(server), sam = UUID().uuidString.lowercased()
            if open { try await hold(server.b, of: sam, in: vault) }
            var asked: [String] = []
            server.intercept = { method, path, body in
                if method == "POST" {
                    asked += path + [body["workspaceId"] as? String ?? ""]
                    return (500, ["message": "No."])
                }
                // Only Sam's drive could tell, and it doesn't here.
                return open ? nil : (404, ["code": "not-found", "message": "Folder not found."])
            }
            let file = try kept(in: server.b, of: sam).file
            await #expect(throws: DriveAPIError.self) { try await vault.uploadKept(file, name: "Scan.pdf", mime: nil, in: server.b, of: sam, over: nil) }
            #expect(server.begins.isEmpty && !asked.contains(server.workspace) && asked.contains(sam) == open)
            #expect(FileManager.default.fileExists(atPath: file.path))
        }

        /*
         * This person's own folder isn't open here yet (a start), and Sam's of the same id is. Fails if what is queued for one's
         * own drive, a new file or a new version, is sealed for Sam's.
         */
        @Test(arguments: [true, false]) func whatIsQueuedGoesToThisPersonsOwnDrive(over: Bool) async throws {
            let server = try FakeDrive(), vault = try await RotationTests().readyVault(server), sam = UUID().uuidString.lowercased()
            for id in over ? [server.b, server.g] : [server.b] { try await hold(id, of: sam, in: vault) }
            #expect(await vault.item(server.b)?.node.workspaceId == sam)
            let content = try fixtures.file()
            let look = try await vault.sealQueued(fileURL: content, name: "late.txt", mime: "text/plain", in: server.b, replacingId: over ? server.g : nil,
                                                  replacingVersionId: server.nodes[server.g]?.currentVersion?.id, goesOver: { _ in }, thumbnail: nil,
                                                  into: content.deletingLastPathComponent(), since: nil)
            guard case .sealed(let sealed) = look else { Issue.record("not sealed"); return }
            #expect(sealed.workspaceId == server.workspace && sealed.parentId == server.b && sealed.replacing == over)
        }

        /* Fails if a queued file whose folder is gone is told by Sam's folder of the same id, and tried again for good. */
        @Test func aFolderOfOnesOwnThatIsGoneIsNotSams() async throws {
            let server = try FakeDrive(), vault = try await RotationTests().readyVault(server), sam = UUID().uuidString.lowercased(), folder = server.b
            try await hold(folder, of: sam, in: vault)
            nonisolated(unsafe) let workspace = try DamagedItemTests.served(server)
            server.intercept = { _, path, _ in
                switch path.last {
                case "workspace": (200, workspace)
                case "changes": (200, DamagedItemTests.quietFeed)
                default: path.contains(folder) && !path.contains(sam) ? (404, ["code": "not-found", "message": "This item no longer exists."]) : nil
                }
            }
            #expect(await vault.intoFolder(DriveAPIError.notFound("This item no longer exists."), folder) is FolderGone)
        }

        /* A picked folder's own folders. Fails if one meant for Sam's folder is made in this person's own of the same id. */
        @Test func aFolderAddedToAShareIsMadeThere() async throws {
            let server = try FakeDrive(), vault = try await fixtures.readyVault(server), sam = UUID().uuidString.lowercased()
            try await hold(server.b, of: sam, in: vault)
            var asked: [String] = []
            server.intercept = { method, path, body in
                guard method == "POST" else { return nil }
                asked += path + [body["workspaceId"] as? String ?? ""]
                return (500, ["message": "No."])
            }
            await #expect(throws: DriveAPIError.self) { try await vault.createFolder(in: server.b, of: sam, name: "Trips") }
            #expect(asked.contains(sam) && !asked.contains(server.workspace))
        }

        /* Fails if Retry writes over a file that was moved to another folder, seen there by this phone or not, or over a newer one. */
        @Test(arguments: ["moved", "moved, seen there", "newer", "neither"]) func onlyTheFileThePersonSawInThatFolderIsReplaced(_ what: String) async throws {
            let server = try FakeDrive(), vault = try await fixtures.readyVault(server)
            let version = try #require(await vault.item(server.g)?.node.currentVersion?.id)
            let file = try kept(in: server.b, of: server.workspace, over: .init(id: server.g, versionId: version)).file
            if what.hasPrefix("moved") { try server.movedElsewhere(server.g, to: server.a) }
            if what == "moved, seen there" { _ = try await vault.listChildren(of: server.a) }
            if what == "newer" { _ = try server.savedElsewhere(server.g) }
            var begun = 0
            server.intercept = { method, path, _ in
                if method == "POST", path.last == "uploads" { begun += 1 }
                return nil
            }
            func send() async throws { try await vault.uploadKept(file, name: "Scan.pdf", mime: nil, in: server.b, of: server.workspace, over: .init(id: server.g, versionId: version)) }
            if what == "neither" { try await send() } else { await #expect(throws: DriveAPIError.self) { try await send() } }
            #expect(begun == (what == "neither" ? 1 : 0))
            #expect(FileManager.default.fileExists(atPath: file.path) == (what != "neither"))
        }

        /*
         * The server makes room first. Fails if the file is given up, goes into a folder in the Trash, or goes over a version the
         * person never saw; or if it leaves the phone without being there.
         */
        @Test(arguments: ["nothing", "trashed", "newer"]) func aFileWaitsForRoom(_ meanwhile: String) async throws {
            let server = try FakeDrive(), vault = try await fixtures.readyVault(server)
            let version = try #require(await vault.item(server.g)?.node.currentVersion?.id)
            let over = SharedUpload.Replaced(id: server.g, versionId: version), file = try kept(in: server.b, of: server.workspace, over: over).file
            var begun = 0
            server.intercept = { method, path, _ in
                guard method == "POST", path.last == "uploads" else { return nil }
                begun += 1
                return begun > 2 ? nil : (503, ["code": "unavailable", "message": "HushOS is making room.", "data": ["retryInSeconds": 60]])
            }
            nonisolated(unsafe) let drive = server
            let room = RoomWait(rest: { _ in
                if meanwhile == "trashed" { drive.locked { _ = drive.trashed.insert(drive.b) } }
                if meanwhile == "newer" { _ = try drive.savedElsewhere(drive.g) }
            })
            func send() async throws { try await vault.uploadKept(file, name: "Scan.pdf", mime: nil, in: server.b, of: server.workspace, over: over, room: room) }
            if meanwhile == "nothing" { try await send() } else { await #expect(throws: (any Error).self) { try await send() } }
            #expect(begun == (meanwhile == "nothing" ? 3 : 1))
            #expect(FileManager.default.fileExists(atPath: file.path) == (meanwhile != "nothing"))
        }

        /* The app stops while the video lands: the next start may find the video alone, or the picture would be there twice. */
        @Test func aPicturesFileIsGoneBeforeItsVideoLands() async throws {
            let server = try FakeDrive(), vault = try await fixtures.readyVault(server)
            let live = try kept(in: server.b, of: server.workspace, live: true), video = try #require(live.video)
            var left: [[Bool]] = []
            server.intercept = { method, path, _ in
                if method == "POST", path.last == "complete" { left.append([live.file, video].map { FileManager.default.fileExists(atPath: $0.path) }) }
                return nil
            }
            let folder = server.b, drive = server.workspace, halves = PhotoHalf.both()
            _ = try await LivePhoto.send { ready in
                try await vault.uploadKept(live.file, name: "Scan.pdf", mime: nil, in: folder, of: drive, over: nil, half: halves.picture, ready: ready)
            } video: { ready in
                try await vault.uploadKept(video, name: "Scan.mov", mime: nil, in: folder, of: drive, over: nil, half: halves.video, ready: ready)
            }
            #expect(left == [[true, true], [false, true]])
            #expect(try FileManager.default.contentsOfDirectory(atPath: root.path).isEmpty)
        }

        /* A phone that can't note that the server was asked: asked all the same, a stop before the answer would let Retry make it two. */
        @Test func theServerIsNotAskedWithoutTheMark() async throws {
            let server = try FakeDrive(), vault = try await fixtures.readyVault(server)
            let file = try kept(in: server.b, of: server.workspace).file, folder = file.deletingLastPathComponent()
            try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: folder.path)
            defer { try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: folder.path) }
            await #expect(throws: (any Error).self) { try await vault.uploadKept(file, name: "Scan.pdf", mime: nil, in: server.b, of: server.workspace, over: nil) }
            #expect(server.completed.isEmpty && server.aborted.count == 1)
            #expect(FileManager.default.fileExists(atPath: file.path) && !SharedUpload.isUnsure(file))
        }
    }
}
