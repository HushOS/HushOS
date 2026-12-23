import Foundation
import Testing
@testable import HushOSKit

/*
 * A kept folder's files: one that keeps failing waits longer each time instead of failing
 * every sync, and never takes the rest with it; copies kept from a share that was stopped go.
 */
/* Every suite that writes the shared kept-files store runs one test at a time, together. */
@Suite(.serialized) enum OfflineStore {}

/* A test's own files and folders, in no drive in particular. */
extension Offline.KeptID: ExpressibleByStringLiteral {
    public init(stringLiteral id: String) { self.init(id: id, workspaceId: nil) }
}

extension OfflineStore {
@Suite struct KeptFolderTests {
    func opened(_ id: String, folder: Bool = false, workspace: String = "own") -> Opened {
        let node = NodeView(id: id, workspaceId: workspace, parentId: "p", kind: folder ? "folder" : "file", keyEpoch: 1, parentKeyEpoch: 1,
                            keyEnvelope: "", metadataVersion: 1, metadataEnvelope: "", currentVersion: nil, trashedAt: nil,
                            changeSeq: 1, createdAt: nil, updatedAt: nil)
        return Opened(node: node, metadata: NodeMetadata(name: id, mime: nil, size: 3, modified: nil, attributes: [:]), nodeKey: nil)
    }

    @Test func aFailingFileWaitsLongerEachTimeUpToAnHour() throws {
        Offline.forgetAll()
        let start = Date(timeIntervalSince1970: 1_000_000)
        let first = try #require(Offline.recordKeepFailure("f1", folder: "k", reason: "Couldn’t reach HushOS.", now: start))
        #expect(first.attempts == 1)
        #expect(first.retryAt == start.addingTimeInterval(30))
        #expect(!Offline.isKeepDue("f1", now: start.addingTimeInterval(29)))
        #expect(Offline.isKeepDue("f1", now: start.addingTimeInterval(30)))
        let second = try #require(Offline.recordKeepFailure("f1", folder: "k", reason: "Again.", now: start))
        #expect(second.retryAt == start.addingTimeInterval(60))
        #expect(second.reason == "Again.")
        for _ in 0 ..< 20 { Offline.recordKeepFailure("f1", folder: "k", reason: "x", now: start) }
        #expect(Offline.keepFailures()["f1"]?.retryAt == start.addingTimeInterval(3600))
        Offline.forgetAll()
    }

    @Test func oneFailureLeavesTheRestOfTheFolderKeptAndClearsWhenTheFileComesDown() {
        Offline.forgetAll()
        Offline.rememberFolder(opened("k", folder: true))
        Offline.remember(opened("ok-1"), folder: "k")
        Offline.recordKeepFailure("bad", folder: "k", reason: "Couldn’t update the copy.")
        #expect(Offline.isFolderKept("k"))
        #expect(Offline.isKept("ok-1"))
        #expect(Offline.keepFailures(in: "k").map(\.fileId) == ["bad"])
        // Files never failed are always due; the failed one comes down later and its failure goes.
        #expect(Offline.isKeepDue("ok-1"))
        Offline.remember(opened("bad"), folder: "k")
        #expect(Offline.keepFailures(in: "k").isEmpty)
        #expect(Offline.isKeepDue("bad"))
        Offline.forgetAll()
    }

    /* A file with a version, in a drive whose id is one as a server gives them. */
    private func file(_ id: String, _ version: String, drive: String, name: String) -> Opened {
        let node = NodeView(id: id, workspaceId: drive, parentId: "p", kind: "file", keyEpoch: 1, parentKeyEpoch: 1, keyEnvelope: "", metadataVersion: 1, metadataEnvelope: "",
                            currentVersion: VersionView(id: version, objectId: "o", contentKeyEnvelope: "", status: "ready", contentSuite: 1, chunkCount: 1, contentNonce: "",
                                                        plaintextSize: "3", ciphertextSize: "3", readyAt: nil), trashedAt: nil, changeSeq: 1, createdAt: nil, updatedAt: nil)
        return Opened(node: node, metadata: NodeMetadata(name: name, mime: nil, size: 3, modified: nil, attributes: [:]), nodeKey: nil)
    }

    /* Kept as a finished download is: moved into place, then recorded. */
    private func keep(_ item: Opened, _ words: String) throws {
        let partial = try #require(Offline.home).appendingPathComponent("partial-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: partial.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data(words.utf8).write(to: partial)
        try Offline.place(partial, at: try #require(Offline.file(for: item)))
        #expect(Offline.remember(item))
    }

    private func kept(_ item: Opened) throws -> String? { try Offline.localCopy(of: item).map { try String(contentsOf: $0, encoding: .utf8) } }

    /*
     * An own file and a share's file the server gave the same id, both kept: two copies, each its own, and one removed leaves
     * the other. Fails if they are kept in one folder by id alone: keeping the share's deleted the own file's copy, as
     * an older version of it.
     */
    @Test func anOwnFileAndAShareOfTheSameIdAreKeptBesideEachOther() throws {
        try Offline.$home.withValue(FileManager.default.temporaryDirectory.appendingPathComponent("kept-\(UUID().uuidString)", isDirectory: true)) {
            let id = UUID().uuidString.lowercased()
            let mine = file(id, UUID().uuidString.lowercased(), drive: UUID().uuidString.lowercased(), name: "Tax.pdf")
            let theirs = file(id, UUID().uuidString.lowercased(), drive: UUID().uuidString.lowercased(), name: "Trip.pdf")
            try keep(mine, "mine")
            try keep(theirs, "theirs")
            #expect(try kept(mine) == "mine" && kept(theirs) == "theirs")
            Offline.forget(Offline.KeptID(theirs, family: nil))
            #expect(try kept(mine) == "mine" && kept(theirs) == nil)
            Offline.forget(Offline.KeptID(mine, family: nil))
            #expect(try kept(mine) == nil && Offline.entries().isEmpty)
        }
    }

    /* Offline, a file replaced since still opens as it was kept; an answer from the server, a refusal most of all, never does that. */
    @Test func anOlderCopyOpensOnlyWhileTheServerCannotBeReached() throws {
        try Offline.$home.withValue(FileManager.default.temporaryDirectory.appendingPathComponent("kept-\(UUID().uuidString)", isDirectory: true)) {
            let id = UUID().uuidString.lowercased(), drive = UUID().uuidString.lowercased(), other = UUID().uuidString.lowercased()
            let first = file(id, UUID().uuidString.lowercased(), drive: drive, name: "Letter.txt"), second = file(id, UUID().uuidString.lowercased(), drive: drive, name: "Letter.txt")
            let away = DriveAPIError.transport("No connection.")
            try keep(first, "version one")
            let older = try #require(Offline.olderCopy(of: second, after: away))
            #expect(try String(contentsOf: Offline.file(for: older), encoding: .utf8) == "version one")
            #expect(Offline.olderCopy(of: second, after: AuthError.message(AuthError.unreachable)) != nil)
            for answer: Error in [DriveAPIError.forbidden("No."), .server(403, "No."), .notFound("Gone."), .server(500, "Down."), .notAuthenticated()] as [DriveAPIError] {
                #expect(Offline.olderCopy(of: second, after: answer) == nil)
            }
            // The version kept is the current one, or the file is another drive's of the same id: neither is an older copy.
            #expect(Offline.olderCopy(of: first, after: away) == nil)
            #expect(Offline.olderCopy(of: file(id, UUID().uuidString.lowercased(), drive: other, name: "Letter.txt"), after: away) == nil)
            try FileManager.default.removeItem(at: Offline.file(for: older))
            #expect(Offline.olderCopy(of: second, after: away) == nil)
        }
    }

    /*
     * A copy an earlier version kept, in the folder named by its id alone, still opens where it is, and its next version goes
     * there too; a share's file of that id is kept beside it, and once removed nothing of it is left. Fails if an update
     * looks for it elsewhere (On this phone empty until it is all fetched again, and the old plaintext left for good).
     */
    @Test func whatAnEarlierVersionKeptStaysWhereItIs() throws {
        try Offline.$home.withValue(FileManager.default.temporaryDirectory.appendingPathComponent("kept-\(UUID().uuidString)", isDirectory: true)) {
            let (id, drive) = (UUID().uuidString.lowercased(), UUID().uuidString.lowercased())
            let first = file(id, UUID().uuidString.lowercased(), drive: drive, name: "Tax.pdf")
            let version = try #require(first.node.currentVersion?.id)
            let before = Offline.root().appendingPathComponent(id, isDirectory: true)
            let old = before.appendingPathComponent(version, isDirectory: true).appendingPathComponent("Tax.pdf")
            try FileManager.default.createDirectory(at: old.deletingLastPathComponent(), withIntermediateDirectories: true)
            try Data("old".utf8).write(to: old)
            // As that version wrote its list: no mark of where.
            try Offline.write([JSONDecoder().decode(Offline.Entry.self, from: Data(#"{"id":"\#(id)","name":"Tax.pdf","versionId":"\#(version)","keptAt":"2026-12-01T00:00:00Z","workspaceId":"\#(drive)"}"#.utf8))])
            #expect(try kept(first) == "old")
            #expect(Offline.entries().map { Offline.file(for: $0).standardizedFileURL } == [old.standardizedFileURL])

            let next = file(id, UUID().uuidString.lowercased(), drive: drive, name: "Tax.pdf")
            try keep(next, "new")
            #expect(try kept(next) == "new" && Offline.file(for: next)?.path.hasPrefix(before.path) == true)
            let theirs = file(id, UUID().uuidString.lowercased(), drive: UUID().uuidString.lowercased(), name: "Trip.pdf")
            try keep(theirs, "theirs")
            #expect(try kept(next) == "new" && kept(theirs) == "theirs")
            Offline.forget(Offline.KeptID(next, family: nil))
            #expect(!FileManager.default.fileExists(atPath: before.path))
            #expect(try kept(theirs) == "theirs")
        }
    }

    /*
     * Two files an earlier version kept in one folder by one id: separated before anything is put there, each into its own drive's
     * folder, so bringing one up to date leaves the other, and the copy the other had already replaced is missing, to be
     * fetched again. Nothing else that was kept moves. Fails if they go on sharing the folder (each refresh deleted the other's).
     */
    @Test(arguments: [true, false]) func twoOldCopiesOfOneIdAreSeparatedAndNothingElseMoves(bothHere: Bool) throws {
        try Offline.$home.withValue(FileManager.default.temporaryDirectory.appendingPathComponent("kept-\(UUID().uuidString)", isDirectory: true)) {
            let id = UUID().uuidString.lowercased()
            let mine = file(id, UUID().uuidString.lowercased(), drive: UUID().uuidString.lowercased(), name: "Tax.pdf")
            let theirs = file(id, UUID().uuidString.lowercased(), drive: UUID().uuidString.lowercased(), name: "Trip.pdf")
            let alone = file(UUID().uuidString.lowercased(), UUID().uuidString.lowercased(), drive: mine.node.workspaceId, name: "Plan.pdf")
            // As that version left them.
            for (item, here) in [(mine, true), (theirs, bothHere), (alone, true)] {
                let place = try #require(Offline.file(for: item, byDrive: false))
                #expect(Offline.remember(item, byDrive: false))
                guard here else { continue }
                try FileManager.default.createDirectory(at: place.deletingLastPathComponent(), withIntermediateDirectories: true)
                try Data(item.name.utf8).write(to: place)
            }
            Offline.separate()
            #expect(try kept(mine) == "Tax.pdf" && kept(theirs) == (bothHere ? "Trip.pdf" : nil))
            #expect(Offline.localCopy(of: alone) == Offline.file(for: alone, byDrive: false))
            #expect(!FileManager.default.fileExists(atPath: Offline.root().appendingPathComponent(id).path))
            #expect(Offline.entries().count == 3)
            // Each brought up to date by itself.
            let next = file(id, UUID().uuidString.lowercased(), drive: theirs.node.workspaceId, name: "Trip.pdf")
            try keep(next, "newer")
            #expect(try kept(next) == "newer" && kept(mine) == "Tax.pdf")
        }
    }

    /*
     * The two old records claim one version of one name as well, so one path, and its bytes may be either's: they go, neither shows
     * the other's, and each is kept again as its own. Fails if whichever is looked at first takes them (a shared file opened, and
     * was sent, with a personal file's contents).
     */
    @Test func aPathTwoDrivesClaimIsNobodysAndGoes() throws {
        try Offline.$home.withValue(FileManager.default.temporaryDirectory.appendingPathComponent("kept-\(UUID().uuidString)", isDirectory: true)) {
            let (id, version) = (UUID().uuidString.lowercased(), UUID().uuidString.lowercased())
            let mine = file(id, version, drive: UUID().uuidString.lowercased(), name: "Tax.pdf")
            let theirs = file(id, version, drive: UUID().uuidString.lowercased(), name: "Tax.pdf")
            let place = try #require(Offline.file(for: mine, byDrive: false))
            #expect(place == Offline.file(for: theirs, byDrive: false))
            for item in [theirs, mine] { #expect(Offline.remember(item, byDrive: false)) }
            try FileManager.default.createDirectory(at: place.deletingLastPathComponent(), withIntermediateDirectories: true)
            try Data("mine".utf8).write(to: place)
            Offline.separate()
            #expect(try kept(mine) == nil && kept(theirs) == nil)
            #expect(!FileManager.default.fileExists(atPath: place.path) && Offline.entries().count == 2)
            try keep(mine, "mine")
            try keep(theirs, "theirs")
            #expect(try kept(mine) == "mine" && kept(theirs) == "theirs")
        }
    }

    /*
     * Three files the viewer pages through, two of them of one id from two drives: each is a page of its own, found by its drive, and
     * what is fetched for one is never taken for the other's. Fails if pages or fetches go by the id (the first file's bytes stayed
     * on screen under the second's name and menu).
     */
    @Test func twoDrivesFilesOfOneIdAreTwoPages() {
        let id = UUID().uuidString.lowercased()
        let mine = file(id, UUID().uuidString.lowercased(), drive: UUID().uuidString.lowercased(), name: "Tax.pdf")
        let theirs = file(id, UUID().uuidString.lowercased(), drive: UUID().uuidString.lowercased(), name: "Trip.pdf")
        let third = file(UUID().uuidString.lowercased(), UUID().uuidString.lowercased(), drive: mine.node.workspaceId, name: "Plan.pdf")
        let pages = [third, mine, theirs]
        #expect(pages.map { $0.page(in: pages) } == [0, 1, 2])
        #expect(Set(pages.map(\.pageKey)).count == 3)
        // A newer row of the same file is the same page.
        #expect(file(id, UUID().uuidString.lowercased(), drive: theirs.node.workspaceId, name: "Trip 2.pdf").page(in: pages) == 2)
    }

    /*
     * An own file and a share's of one id, both kept and both open here: On this phone has a row for each, and each opens its own.
     * Fails if a kept file is looked up by its id alone (both rows showed, opened and acted on the own one).
     */
    @Test func eachKeptFileIsItsOwnDrivesRow() async throws {
        let session = SharedKeychain.Session(origin: "https://drive.test", token: "t", userId: UUID().uuidString.lowercased())
        let vault = Vault(api: DriveAPI(session: session), session: session, account: CopyEpoch())
        let id = UUID().uuidString.lowercased()
        let mine = file(id, UUID().uuidString.lowercased(), drive: UUID().uuidString.lowercased(), name: "Tax.pdf")
        let theirs = file(id, UUID().uuidString.lowercased(), drive: UUID().uuidString.lowercased(), name: "Trip.pdf")
        for item in [mine, theirs] { _ = try await vault.hold(item.node, nodeKey: try randomBytes(length: 32), metadata: item.metadata, in: item.node.workspaceId) }
        let (first, second) = (Offline.KeptID(mine, family: nil), Offline.KeptID(theirs, family: nil))
        #expect(first != second)
        #expect(await vault.row(of: first)?.name == "Tax.pdf")
        #expect(await vault.row(of: second)?.name == "Trip.pdf")
        // Not open here: its own copy is all there is, never the other's row.
        #expect(await vault.row(of: Offline.KeptID(id: id, workspaceId: UUID().uuidString)) == nil)
        // Nor a family's, for something kept from a share.
        #expect(await vault.row(of: Offline.KeptID(id: id, workspaceId: mine.node.workspaceId, family: UUID().uuidString)) == nil)
    }

    /*
     * A share's folder is coming down when the account signs out: the file under way stops for that, and its keep is about
     * to say it failed. Nothing is written down of it after the wipe, nor is a folder asked for just before. Fails if the
     * names and ids of what was being kept are back on a phone the account left.
     */
    @Test func aKeepTheSignOutStoppedRecordsNothingAfterTheWipe() {
        Offline.forgetAll()
        let account = CopyEpoch()
        let session = SharedKeychain.Session(origin: "https://drive.test", token: "t", userId: UUID().uuidString.lowercased())
        let vault = Vault(api: DriveAPI(session: session), session: session, account: account)
        #expect(vault.rememberFolder(opened("k", folder: true, workspace: "sam")))
        vault.recordKeepFailure("bad", folder: "k", reason: "Couldn’t reach HushOS.")
        #expect(Offline.keepFailures().keys.sorted() == ["bad"])
        TemporaryCopies.endAccount(account)
        Offline.forgetAll()

        vault.recordKeepFailure("next", folder: "k", reason: "It stopped.")
        #expect(!vault.rememberFolder(opened("k2", folder: true, workspace: "sam")))
        #expect(Offline.keepFailures().isEmpty)
        #expect(Offline.keptFolders().isEmpty)
    }

    @Test func removingTheFolderForgetsItsFailures() {
        Offline.forgetAll()
        Offline.rememberFolder(opened("k", folder: true))
        Offline.recordKeepFailure("bad", folder: "k", reason: "x")
        Offline.recordKeepFailure("other", folder: "elsewhere", reason: "y")
        Offline.forgetFolder("k")
        #expect(Offline.keepFailures().keys.sorted() == ["other"])
        Offline.forgetAll()
    }

    @Test func aStoppedShareTakesItsKeptFolderAndFilesButNotOthers() {
        Offline.forgetAll()
        Offline.rememberFolder(opened("mine", folder: true, workspace: "own"))
        Offline.rememberFolder(opened("from-sam", folder: true, workspace: "sam"))
        Offline.rememberFolder(opened("from-priya", folder: true, workspace: "priya"))
        Offline.remember(opened("sam-file", workspace: "sam"), folder: "from-sam")
        Offline.remember(opened("sam-single", workspace: "sam"))
        Offline.remember(opened("own-file", workspace: "own"))
        Offline.remember(opened("priya-file", workspace: "priya"), folder: "from-priya")

        // Sam stopped sharing; Priya's share is still open.
        let removed = Offline.forgetUnshared(own: "own", shared: ["priya"])
        // The folder is said once, its file not apart; the file kept on its own is said too.
        #expect(removed.map(\.id).sorted() == ["from-sam", "sam-single"])
        #expect(Offline.keptFolders().map(\.id).sorted() == ["from-priya", "mine"])
        #expect(Offline.entries().map(\.id).sorted() == ["own-file", "priya-file"])
        Offline.forgetAll()
    }

    /* Sam still shares something: only the file and the folder whose own share ended go, never this drive's or another folder's of the same call. */
    @Test func aStoppedFileGoesWhileItsOwnerStillSharesSomethingElse() {
        Offline.forgetAll()
        Offline.remember(opened("stopped", workspace: "sam"))
        Offline.remember(opened("still", workspace: "sam"))
        Offline.remember(opened("mine", workspace: "own"))
        Offline.rememberFolder(opened("stopped-folder", folder: true, workspace: "sam"))
        Offline.rememberFolder(opened("still-folder", folder: true, workspace: "sam"))
        Offline.remember(opened("in-stopped", workspace: "sam"), folder: "stopped-folder")
        Offline.remember(opened("in-still", workspace: "sam"), folder: "still-folder")
        let ended = [("stopped", "sam"), ("stopped-folder", "sam"), ("mine", "own")].map { Offline.KeptID(id: $0.0, workspaceId: $0.1) }
        let removed = Offline.forgetUnshared(own: "own", shared: ["sam"], ended: Set(ended))
        #expect(removed.map(\.id).sorted() == ["stopped", "stopped-folder"])
        #expect(Offline.entries().map(\.id).sorted() == ["in-still", "mine", "still"])
        #expect(Offline.keptFolders().map(\.id) == ["still-folder"])
        Offline.forgetAll()
    }
}
}
