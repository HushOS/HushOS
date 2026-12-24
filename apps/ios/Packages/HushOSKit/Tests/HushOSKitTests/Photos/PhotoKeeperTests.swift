import Foundation
import HushOSClient
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * The photos' index kept in step with the catalogue (PhotoKeeper, Vault+Photos), against the fake server's change feed. What
 * it gets wrong a person sees: a photo that was deleted, one missing, all of them gone after a start without a network, or
 * somebody else's left on the phone.
 */
extension FakeDrive {
    /* A picture in `folder`, with a value that says when it was taken unless `taken` is nil. `at`: its version, one made anew where nil. */
    @discardableResult
    func folder(_ name: String, in parent: String) throws -> String {
        let (id, key) = (UUID().uuidString.lowercased(), try randomBytes(length: 32))
        let wrapped = try nodeWrap(ctx: NodeKeyContext(workspaceId: workspace, nodeId: id, parentId: parent, parentKeyEpoch: 1, keyEpoch: 1), parentKey: try serverKeyForTests(parent), nodeKey: key)
        let metadata = try metadataSeal(ctx: MetadataContext(workspaceId: workspace, nodeId: id, metadataVersion: 1), nodeKey: key,
                                        metadata: NodeMetadata(name: name, mime: nil, size: nil, modified: nil, attributes: [:]))
        nodes[id] = NodeView(
            id: id, workspaceId: workspace, parentId: parent, kind: "folder", keyEpoch: 1, parentKeyEpoch: 1, keyEnvelope: base64urlEncode(bytes: wrapped),
            metadataVersion: 1, metadataEnvelope: base64urlEncode(bytes: metadata), currentVersion: nil,
            trashedAt: nil, changeSeq: 1, createdAt: nil, updatedAt: "2026-12-01T00:00:00.000Z"
        )
        return id
    }

    func picture(_ name: String, in folder: String, taken: Int64?, modified: String = "2020-05-01T00:00:00.000Z", id: String = UUID().uuidString.lowercased(),
                 thumbnail: UInt32 = 900, details: UInt64 = 1) throws -> String {
        let parentKey = try serverKeyForTests(folder)
        let key = try nodes[id].map { _ in try serverKeyForTests(id) } ?? randomBytes(length: 32)
        let wrapped = try nodeWrap(ctx: NodeKeyContext(workspaceId: workspace, nodeId: id, parentId: folder, parentKeyEpoch: 1, keyEpoch: 1), parentKey: parentKey, nodeKey: key)
        let (versionId, objectId) = (UUID().uuidString.lowercased(), UUID().uuidString.lowercased())
        let content = try randomBytes(length: 32)
        let sealed = try versionSeal(ctx: VersionContext(workspaceId: workspace, nodeId: id, versionId: versionId, objectId: objectId), nodeKey: key,
                                     contentKey: content, plaintextSize: 10, thumbnailBytes: thumbnail)
        var attributes: [String: String] = [:]
        if let taken {
            let said = PhotoSaid(kind: .picture, edited: false, taken: .local(at: taken, offsetMinutes: 0), place: .none, lengthMs: nil, pair: .none, fingerprint: nil)
            attributes[photoAttribute()] = try photoSeal(details: said, contentKey: content, ctx: PhotoContext(workspaceId: workspace, objectId: objectId), owner: nil)
        }
        let metadata = try metadataSeal(ctx: MetadataContext(workspaceId: workspace, nodeId: id, metadataVersion: details), nodeKey: key,
                                        metadata: NodeMetadata(name: name, mime: nil, size: 10, modified: modified, attributes: attributes))
        nodes[id] = NodeView(
            id: id, workspaceId: workspace, parentId: folder, kind: "file", keyEpoch: 1, parentKeyEpoch: 1, keyEnvelope: base64urlEncode(bytes: wrapped),
            metadataVersion: details, metadataEnvelope: base64urlEncode(bytes: metadata),
            currentVersion: VersionView(id: versionId, objectId: objectId, contentKeyEnvelope: base64urlEncode(bytes: sealed.envelope), status: "ready",
                                        contentSuite: 3, chunkCount: 1, contentNonce: base64urlEncode(bytes: try randomBytes(length: 16)),
                                        plaintextSize: nil, ciphertextSize: nil, readyAt: "2021-01-01T00:00:00.000Z"),
            trashedAt: nil, changeSeq: 1, createdAt: nil, updatedAt: "2026-12-01T00:00:00.000Z"
        )
        return id
    }
}

extension OnFakeDrive {
@Suite struct PhotoKeeperTests {
    private static let day: Int64 = 86_400_000
    private static let noon: Int64 = 1_700_000_000_000

    /* One phone of the account: its disk stays between two starts. */
    private final class Phone: @unchecked Sendable {
        let feed: FeedServer
        let accountKey: Data
        let mirror = CatalogueFeedTests.newMirror()
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("photo-index-\(UUID().uuidString)", isDirectory: true)
        let session = CopyEpoch()
        private let lock = NSLock()
        private var says = true
        private var seq = 100
        private var asked = false
        var drive: FakeDrive { feed.drive }
        /* What the server says of Photos. */
        var on: Bool { get { lock.withLock { says } } set { lock.withLock { says = newValue } } }
        /* True the first time alone. */
        func isFirst() -> Bool { lock.withLock { defer { asked = true }; return !asked } }
        /* The next change number. */
        func next() -> Int { lock.withLock { seq += 1; return seq } }

        init() throws {
            feed = try FeedServer()
            accountKey = try randomBytes(length: 32)
            drive.intercept = { [weak self] method, parts, _ in
                guard let self, method == "GET", parts.last == "capabilities" else { return nil }
                return (200, on ? ["photos": true] : [:])
            }
        }

        /* The app started: a vault that hasn't built its catalogue. */
        func start(_ page: Int = 50) async throws -> Vault {
            let vault = try await CatalogueFeedTests().vault(feed, page: page, at: mirror, account: session)
            await vault.adopt(accountKey: accountKey)
            await vault.useTestPhotos(in: folder)
            return vault
        }

        @discardableResult
        func picture(_ name: String, in folder: String, taken: Int64?, id: String = UUID().uuidString.lowercased(), details: UInt64 = 1) throws -> String {
            let made = try drive.picture(name, in: folder, taken: taken, id: id, details: details)
            feed.show(made, at: next())
            return made
        }

        /* A row of the server's changed. */
        func change(_ id: String, trashedAt: String?) {
            drive.nodes[id] = drive.nodes[id]!.with(trashedAt: .some(trashedAt))
            feed.show(id, at: next())
        }

        func rename(_ id: String, _ name: String) throws {
            let row = drive.nodes[id]!
            let sealed = try metadataSeal(ctx: MetadataContext(workspaceId: drive.workspace, nodeId: id, metadataVersion: row.metadataVersion + 1), nodeKey: try drive.serverKeyForTests(id),
                                          metadata: NodeMetadata(name: name, mime: nil, size: nil, modified: nil, attributes: [:]))
            drive.nodes[id] = row.with(metadataVersion: row.metadataVersion + 1, metadataEnvelope: base64urlEncode(bytes: sealed))
            feed.show(id, at: next())
        }

        var kept: URL { folder.appendingPathComponent(drive.workspace) }
    }

    private static func quick(_ change: (inout PhotoKeeper.Pace) -> Void = { _ in }) -> PhotoKeeper.Pace {
        var pace = PhotoKeeper.Pace(rows: 2, values: 1, tell: .milliseconds(1), keep: .milliseconds(1), again: .milliseconds(5), backup: .seconds(300))
        change(&pace)
        return pace
    }

    private func keeper(_ vault: Vault, _ phone: Phone, pace: PhotoKeeper.Pace = quick()) async -> PhotoKeeper {
        let keeper = PhotoKeeper(space: phone.drive.workspace, vault: vault, pace: pace) { _ in }
        await vault.begin(keeper)
        await keeper.start()
        return keeper
    }

    private func ids(_ keeper: PhotoKeeper) async -> [String]? {
        guard let index = await keeper.index else { return nil }
        let timeline = photoTimeline(spaces: [PhotoSpace(index: index, ownOnly: false)], zone: [])
        return timeline.ids(first: 0, count: timeline.count())
    }

    /* What the keeper has once it has `wanted`, or after some seconds whatever it has. */
    private func settles(_ keeper: PhotoKeeper, on wanted: [String]) async -> [String]? {
        for _ in 0 ..< 1_000 {
            if await ids(keeper) == wanted { break }
            try? await Task.sleep(for: .milliseconds(5))
        }
        return await ids(keeper)
    }

    private func isKept(_ phone: Phone, within seconds: Double = 5) async -> Data? {
        for _ in 0 ..< Int(seconds * 200) {
            if let data = try? Data(contentsOf: phone.kept) { return data }
            try? await Task.sleep(for: .milliseconds(5))
        }
        return nil
    }

    @Test func thePhotosOfTheTreeAreThereByTheDayTheyWereTakenAndNothingElseIs() async throws {
        let phone = try Phone()
        let old = try phone.picture("old.jpg", in: phone.drive.a, taken: Self.noon - 9 * Self.day)
        let new = try phone.picture("new.jpg", in: phone.drive.b, taken: Self.noon)
        let middle = try phone.picture("middle.jpg", in: phone.drive.a, taken: Self.noon - Self.day)
        let vault = try await phone.start()
        let keeper = await keeper(vault, phone)
        #expect(await vault.buildCatalogue())
        // f.txt and g.txt are in the same folders.
        #expect(await settles(keeper, on: [new, middle, old]) == [new, middle, old])
        let index = try #require(await keeper.index)
        let photos = photoTimeline(spaces: [PhotoSpace(index: index, ownOnly: false)], zone: []).photos(first: 0, count: 9)
        #expect(photos.allSatisfy { $0.dated && $0.thumbnail && !$0.video })
        #expect(photos.first?.versionId == phone.drive.nodes[new]?.currentVersion?.id)
    }

    /* A file whose value says nothing of the day stands at its own date, never at when its row last changed (a move). */
    @Test func aPhotoWithoutADayStandsAtTheFilesOwn() async throws {
        let phone = try Phone()
        // A camera's own format, a photo without a date too.
        let raw = try phone.picture("DSC_1.nef", in: phone.drive.a, taken: nil)
        let vault = try await phone.start()
        let keeper = await keeper(vault, phone)
        #expect(await vault.buildCatalogue())
        #expect(await settles(keeper, on: [raw]) == [raw])
        let index = try #require(await keeper.index)
        let photo = try #require(photoTimeline(spaces: [PhotoSpace(index: index, ownOnly: false)], zone: []).photos(first: 0, count: 1).first)
        #expect(!photo.dated)
        #expect(photo.clock == 1_588_291_200_000)
    }

    @Test func whatChangesElsewhereComesAndGoesWithTheNextSync() async throws {
        let phone = try Phone()
        let one = try phone.picture("one.jpg", in: phone.drive.a, taken: Self.noon)
        let two = try phone.picture("two.jpg", in: phone.drive.a, taken: Self.noon - Self.day)
        let vault = try await phone.start()
        let keeper = await keeper(vault, phone)
        #expect(await vault.buildCatalogue())
        #expect(await settles(keeper, on: [one, two]) == [one, two])

        let three = try phone.picture("three.jpg", in: phone.drive.b, taken: Self.noon + Self.day)
        phone.change(two, trashedAt: "2026-12-02T00:00:00.000Z")
        _ = try await vault.sync()
        #expect(await settles(keeper, on: [three, one]) == [three, one])

        // Another picture in its place, of another day.
        try phone.picture("one.jpg", in: phone.drive.a, taken: Self.noon + 2 * Self.day, id: one, details: 2)
        _ = try await vault.sync()
        #expect(await settles(keeper, on: [one, three]) == [one, three])

        // The folder into the Trash and back: no row of what is inside changes with it.
        phone.change(phone.drive.a, trashedAt: "2026-12-03T00:00:00.000Z")
        _ = try await vault.sync()
        #expect(await settles(keeper, on: [three]) == [three])
        phone.change(phone.drive.a, trashedAt: nil)
        _ = try await vault.sync()
        #expect(await settles(keeper, on: [one, three]) == [one, three])
    }

    /* What this phone's own write took out of view goes before the feed says anything, and comes back with an undo. */
    @Test func aFolderPutInTheTrashHereTakesItsPhotosAtOnce() async throws {
        let phone = try Phone()
        let one = try phone.picture("one.jpg", in: phone.drive.a, taken: Self.noon)
        let vault = try await phone.start()
        let keeper = await keeper(vault, phone)
        #expect(await vault.buildCatalogue())
        #expect(await settles(keeper, on: [one]) == [one])
        let folder = NodeRef(workspaceId: phone.drive.workspace, nodeId: phone.drive.a)
        await vault.hideWrite(folder, as: .trashed)
        #expect(await settles(keeper, on: []) == [])
        await vault.unhideWrite(folder)
        #expect(await settles(keeper, on: [one]) == [one])
    }

    /*
     * A sync that changes a folder's name reads its row anew. Fails if that counts as news of all of it: every sync that touches
     * a folder would read 50,000 rows again.
     */
    @Test func aFolderWithAnotherNameIsNoNewsOfWhatIsInside() async throws {
        let phone = try Phone()
        try phone.picture("one.jpg", in: phone.drive.a, taken: Self.noon)
        let vault = try await phone.start()
        #expect(await vault.buildCatalogue())
        await vault.listenForPhotoNews()
        try phone.rename(phone.drive.a, "Another name")
        _ = try await vault.sync()
        #expect(await !vault.isAllPhotoNews())
        phone.change(phone.drive.a, trashedAt: "2026-12-03T00:00:00.000Z")
        _ = try await vault.sync()
        #expect(await vault.isAllPhotoNews())
    }

    @Test func theNextStartHasThemBeforeTheTreeIsOpen() async throws {
        let phone = try Phone()
        let one = try phone.picture("one.jpg", in: phone.drive.a, taken: Self.noon)
        let first = try await phone.start()
        let begun = await keeper(first, phone)
        #expect(await first.buildCatalogue())
        #expect(await settles(begun, on: [one]) == [one])
        // As the app does when it leaves the screen: what was kept meanwhile may have had fewer.
        await begun.keepNow()
        #expect(await isKept(phone) != nil)
        await begun.stop()

        let second = try await phone.start()
        let again = await keeper(second, phone)
        #expect(await settles(again, on: [one]) == [one])
        #expect(await second.catalogueState == .idle)
        // Deleted meanwhile: gone once the tree says so, never before.
        phone.feed.bury(one, at: phone.next())
        #expect(await second.buildCatalogue())
        #expect(await settles(again, on: []) == [])
    }

    /* A tree that stops answering halfway through a walk has named only some of them: the rest aren't gone. */
    @Test func aWalkBrokenOffTakesNothingAway() async throws {
        let phone = try Phone()
        var all: [String] = []
        for n in 0 ..< 6 { all.append(try phone.picture("\(n).jpg", in: phone.drive.a, taken: Self.noon - Int64(n) * Self.day)) }
        let first = try await phone.start()
        let begun = await keeper(first, phone)
        #expect(await first.buildCatalogue())
        #expect(await settles(begun, on: all) == all)
        // As the app does when it leaves the screen: what was kept meanwhile may have had fewer.
        await begun.keepNow()
        #expect(await isKept(phone) != nil)
        await begun.stop()

        let second = try await phone.start()
        phone.feed.bury(all[5], at: phone.next())
        let walked = AsyncStream<Void>.makeStream()
        let again = await keeper(second, phone, pace: Self.quick { pace in
            pace.between = { [weak second] in
                if phone.isFirst() { await second?.stopAnswering() }
                walked.continuation.yield()
            }
        })
        #expect(await second.buildCatalogue())
        for await _ in walked.stream { break }
        try await Task.sleep(for: .milliseconds(50))
        #expect(await ids(again) == all)
        // It goes on: looked through again, and what isn't there goes.
        await second.answerAgain()
        #expect(await settles(again, on: Array(all.dropLast())) == Array(all.dropLast()))
    }

    /* A disk that doesn't answer (a phone not unlocked since it started) is no empty index: written over, everything is read anew. */
    @Test func aKeptIndexThatCantBeReadJustNowIsTriedAgainAndNeverReplaced() async throws {
        let phone = try Phone()
        let one = try phone.picture("one.jpg", in: phone.drive.a, taken: Self.noon)
        let first = try await phone.start()
        let begun = await keeper(first, phone)
        #expect(await first.buildCatalogue())
        #expect(await settles(begun, on: [one]) == [one])
        await begun.keepNow()
        let kept = try #require(await isKept(phone))
        await begun.stop()

        try FileManager.default.setAttributes([.posixPermissions: 0], ofItemAtPath: phone.kept.path)
        let second = try await phone.start()
        let again = await keeper(second, phone)
        #expect(await second.buildCatalogue())
        try await Task.sleep(for: .milliseconds(80))
        #expect(await again.index == nil)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: phone.kept.path)
        #expect(try Data(contentsOf: phone.kept) == kept)
        #expect(await settles(again, on: [one]) == [one])
    }

    /* One that is another account's, or damaged, is none: all of it is read again. */
    @Test func aKeptIndexThatDoesntOpenIsReadAnew() async throws {
        let phone = try Phone()
        let one = try phone.picture("one.jpg", in: phone.drive.a, taken: Self.noon)
        try FileManager.default.createDirectory(at: phone.folder, withIntermediateDirectories: true)
        try Data(repeating: 7, count: 500).write(to: phone.kept)
        let vault = try await phone.start()
        let keeper = await keeper(vault, phone)
        #expect(await vault.buildCatalogue())
        #expect(await settles(keeper, on: [one]) == [one])
    }

    @Test func nothingIsWrittenOnceTheSessionEnded() async throws {
        let phone = try Phone()
        try phone.picture("one.jpg", in: phone.drive.a, taken: Self.noon)
        let vault = try await phone.start()
        #expect(await vault.keepPhotoIndex(phone.drive.workspace, Data([1]), life: 0))
        try FileManager.default.removeItem(at: phone.folder)
        TemporaryCopies.forgetLock.withLock { phone.session.value += 1 }
        #expect(await !vault.keepPhotoIndex(phone.drive.workspace, Data([1]), life: 0))
        #expect(!FileManager.default.fileExists(atPath: phone.kept.path))
        #expect(AccountStore.accountFiles.contains("local/" + PhotoFile.folder.lastPathComponent))
    }

    /* The server refuses the drive: its photos go from the screen and from the disk, and none is written from what was out. */
    @Test func aRefusedDrivesPhotosGo() async throws {
        let phone = try Phone()
        let one = try phone.picture("one.jpg", in: phone.drive.a, taken: Self.noon)
        let vault = try await phone.start()
        let keeper = await keeper(vault, phone)
        #expect(await vault.buildCatalogue())
        #expect(await settles(keeper, on: [one]) == [one])
        #expect(await isKept(phone) != nil)
        phone.feed.refusing = true
        await #expect(throws: DriveAPIError.self) { try await vault.sync() }
        #expect(!FileManager.default.fileExists(atPath: phone.kept.path))
        #expect(await settles(keeper, on: []) == [])
        #expect(await !vault.keepPhotoIndex(phone.drive.workspace, Data([1]), life: 0))
    }

    /* The disk doesn't let go of the index just then. Fails if the drive's own copy goes without it: nothing would try again. */
    @Test func aRefusedDriveWhoseIndexDidntGoIsOwedWhole() async throws {
        let phone = try Phone()
        let one = try phone.picture("one.jpg", in: phone.drive.a, taken: Self.noon)
        let vault = try await phone.start()
        let keeper = await keeper(vault, phone)
        #expect(await vault.buildCatalogue())
        #expect(await settles(keeper, on: [one]) == [one])
        #expect(await isKept(phone) != nil)
        await keeper.stop()
        func hold(_ held: Bool) throws { try FileManager.default.setAttributes([.posixPermissions: held ? 0o500 : 0o700], ofItemAtPath: phone.folder.path) }
        func copied() throws -> Bool { try !#require(Mirror(url: phone.mirror)).workspaces().isEmpty }
        try hold(true)
        defer { try? hold(false) }
        phone.feed.refusing = true
        await #expect(throws: DriveAPIError.self) { try await vault.sync() }
        #expect(FileManager.default.fileExists(atPath: phone.kept.path))
        #expect(try copied())
        try hold(false)
        #expect(await vault.workspaceFromDevice() == nil)
        #expect(await vault.refusedCopyGone())
        #expect(!FileManager.default.fileExists(atPath: phone.kept.path))
        #expect(try !copied())
    }

    @Test func photosAreKeptOnlyWhereTheServerHasThemSwitchedOn() async throws {
        let phone = try Phone()
        let one = try phone.picture("one.jpg", in: phone.drive.a, taken: Self.noon)
        phone.on = false
        let vault = try await phone.start()
        #expect(await vault.buildCatalogue())
        try await vault.keepPhotos { _ in }
        #expect(await vault.photoKeeper == nil)

        phone.on = true
        try await vault.keepPhotos { _ in }
        let keeper = try #require(await vault.photoKeeper)
        #expect(await settles(keeper, on: [one]) == [one])
        #expect(await isKept(phone) != nil)

        // The next start, with no answer: as it said last.
        let second = try await phone.start()
        phone.drive.intercept = { _, parts, _ in if parts.last == "capabilities" { throw URLError(.notConnectedToInternet) } else { nil } }
        await #expect(throws: (any Error).self) { try await second.keepPhotos { _ in } }
        let again = try #require(await second.photoKeeper)
        #expect(await settles(again, on: [one]) == [one])

        // Switched off: nothing of them stays.
        phone.drive.intercept = { _, parts, _ in parts.last == "capabilities" ? (200, [:]) : nil }
        try await second.keepPhotos { _ in }
        #expect(await second.photoKeeper == nil)
        #expect(!FileManager.default.fileExists(atPath: phone.kept.path))
    }

    /* A picture without a day of its own is a photo where another of the account's phones backs up to, at any depth. */
    @Test func aPlainPictureCountsInAFolderAnotherPhoneBacksUpTo() async throws {
        let phone = try Phone()
        let inside = try phone.drive.folder("2026", in: phone.drive.a)
        phone.feed.show(inside, at: phone.next())
        let plain = try phone.picture("screen.png", in: inside, taken: nil)
        try phone.picture("other.png", in: phone.drive.b, taken: nil)
        let record = BackupRecordTests.Served(phone.drive)
        let inner = phone.drive.intercept
        phone.drive.intercept = { method, parts, body in
            if parts.last == "capabilities" { return (200, ["photos": true]) }
            return try inner?(method, parts, body)
        }
        let begun = try record.reading().change(changes: [.start(id: UUID().uuidString.lowercased()), .device(name: "Tablet", to: [BackupPlace(space: phone.drive.workspace, folder: phone.drive.a)])])
        try record.store(try #require(begun.document))

        let vault = try await phone.start()
        await vault.useTestDevice(UUID().uuidString.lowercased())
        let keeper = await keeper(vault, phone)
        #expect(await vault.buildCatalogue())
        #expect(await settles(keeper, on: [plain]) == [plain])

        // The next start knows the folders before the record is read, or the picture would go and come again.
        record.recordDown = 503
        let second = try await phone.start()
        #expect(await second.buildCatalogue())
        let rows = try #require(await second.photoRows([plain], life: 0)).rows
        #expect(rows.map(\.backedUp) == [true])
    }
}
}

extension Vault {
    func useTestPhotos(in folder: URL) { photoFolder = folder }
    /* As a keeper does, without one that takes them. */
    func listenForPhotoNews() {
        photoNews.wake = {}
        opened.changed = { [photoNews] in photoNews.row($0, was: $1, now: $2) }
    }
    func isAllPhotoNews() -> Bool { photoNews.take().all }
    func useTestDevice(_ id: String) { backupDeviceId = id }
    /* As a key change on this phone leaves the catalogue while it goes on; and as it is again after it. */
    func stopAnswering() { catalogueState = .idle }
    func answerAgain() { catalogueState = .ready }
}
