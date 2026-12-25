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
            try await vault.photosAreOn()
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

        /* What the disk has, by another process's own look at it. */
        func kept(_ space: String? = nil) throws -> Data? { try #require(Mirror(url: mirror)).photoIndex(of: space ?? drive.workspace) }
    }

    private static func quick(_ change: (inout PhotoKeeper.Pace) -> Void = { _ in }) -> PhotoKeeper.Pace {
        var pace = PhotoKeeper.Pace(rows: 2, values: 1, tell: .milliseconds(1), keep: .milliseconds(1), again: .milliseconds(5), backup: .seconds(300))
        change(&pace)
        return pace
    }

    /* While another connection, as Files has one, does `sql` to the disk. */
    private func other(_ phone: Phone, _ sql: String) throws { try #expect(#require(Mirror(url: phone.mirror)).exec(sql)) }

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
            if let data = try? phone.kept() { return data }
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

        // Its tree has heard that one was deleted before the walk begins: a walk under way as that comes is told so by name, and takes that one away.
        let second = try await phone.start()
        phone.feed.bury(all[5], at: phone.next())
        #expect(await second.buildCatalogue())
        let walked = AsyncStream<Void>.makeStream()
        let again = await keeper(second, phone, pace: Self.quick { pace in
            pace.between = { [weak second] in
                if phone.isFirst() { await second?.stopAnswering() }
                walked.continuation.yield()
            }
        })
        for await _ in walked.stream { break }
        try await Task.sleep(for: .milliseconds(50))
        #expect(await ids(again) == all)
        // It goes on: looked through again, and what isn't there goes.
        await second.answerAgain()
        #expect(await settles(again, on: Array(all.dropLast())) == Array(all.dropLast()))
    }

    /* The drive was asked for anew, only its first page came, and the next start has no network: the photos on the others aren't gone. */
    @Test func aDriveFetchedHalfwayTakesNothingAway() async throws {
        let phone = try Phone()
        var all: [String] = []
        for n in 0 ..< 6 { all.append(try phone.picture("\(n).jpg", in: phone.drive.a, taken: Self.noon - Int64(n) * Self.day)) }
        let first = try await phone.start()
        let begun = await keeper(first, phone)
        #expect(await first.buildCatalogue())
        #expect(await settles(begun, on: all) == all)
        await begun.keepNow()
        #expect(await isKept(phone) != nil)
        await begun.stop()

        // The first request says to start over, the second brings the folders and three photos, the third never comes back.
        phone.feed.purge(all[5], tombstone: phone.next())
        phone.feed.failing = [phone.feed.asked.count + 3]
        _ = await (try await phone.start(8)).buildCatalogue()
        phone.feed.failing = Set(phone.feed.asked.count + 1 ... phone.feed.asked.count + 20)
        let next = try await phone.start(8)
        // Open from this phone alone.
        #expect(await !next.buildCatalogue())
        #expect(await next.catalogueState == .ready)
        #expect(await next.photosInTheTree() == 3)
        let again = await keeper(next, phone)
        // What was kept is there; then the walk comes by.
        #expect(await settles(again, on: all) == all)
        try await Task.sleep(for: .milliseconds(300))
        #expect(await ids(again) == all)
        // The rest came: only the one deleted meanwhile goes.
        phone.feed.failing = []
        try await next.sync()
        #expect(await settles(again, on: Array(all.dropLast())) == Array(all.dropLast()))
    }

    /*
     * A row waits to be opened as the walk comes by (another process changed it on the disk just then): its photo stays. The walk
     * hasn't ended with that, so what is gone from the drive goes with another one once the row is there, which only says
     * something of itself.
     */
    @Test func aRowOnItsWayBackInKeepsItsPhoto() async throws {
        let phone = try Phone()
        var all: [String] = []
        for n in 0 ..< 4 { all.append(try phone.picture("\(n).jpg", in: phone.drive.a, taken: Self.noon - Int64(n) * Self.day)) }
        let first = try await phone.start()
        let begun = await keeper(first, phone)
        #expect(await first.buildCatalogue())
        #expect(await settles(begun, on: all) == all)
        await begun.keepNow()
        #expect(await isKept(phone) != nil)
        await begun.stop()

        phone.feed.bury(all[3], at: phone.next())
        let second = try await phone.start()
        #expect(await second.buildCatalogue())
        let row = try #require(await second.takeAway(all[1], of: phone.drive.workspace))
        let again = await keeper(second, phone)
        // What was kept is there; then the walk comes by.
        #expect(await settles(again, on: all) == all)
        try await Task.sleep(for: .milliseconds(150))
        #expect(await ids(again) == all)
        await second.putBack(row)
        #expect(await settles(again, on: Array(all.dropLast())) == Array(all.dropLast()))
    }

    /*
     * A photo moved into a folder whose page this phone missed: the sync finds that and fetches the drive anew, for as long as it
     * takes. Fails if the photos are looked through meanwhile and it is dropped.
     */
    @Test func aPhotoOfAFolderStillBeingFetchedStays() async throws {
        let phone = try Phone()
        let one = try phone.picture("one.jpg", in: phone.drive.a, taken: Self.noon)
        let two = try phone.picture("two.jpg", in: phone.drive.a, taken: Self.noon - Self.day)
        let vault = try await phone.start()
        let keeper = await keeper(vault, phone)
        #expect(await vault.buildCatalogue())
        #expect(await settles(keeper, on: [one, two]) == [one, two])

        let new = try phone.drive.folder("New", in: phone.drive.root)
        phone.feed.show(new, at: phone.next())
        try phone.picture("two.jpg", in: new, taken: Self.noon - Self.day, id: two, details: 2)
        phone.feed.hideOnce = [new]
        let held = phone.feed.hold(request: phone.feed.asked.count + 2)
        let syncing = Task { try await vault.sync() }
        await held.arrived()
        #expect(await vault.catalogueWhole)
        await vault.photosAgain()
        try await Task.sleep(for: .milliseconds(80))
        #expect(await ids(keeper) == [one, two])
        held.release()
        _ = try await syncing.value
        try await Task.sleep(for: .milliseconds(80))
        #expect(await settles(keeper, on: [one, two]) == [one, two])
    }

    /*
     * A folder was moved into the one photos are backed up to, and its row came with a listing before the feed said so: only then
     * does the tree have it there. Fails if what is inside, which says nothing, is left as it was.
     */
    @Test func whatIsInAFolderTheFeedMovesIsLookedAtAgain() async throws {
        let phone = try Phone()
        let vault = try await phone.start()
        #expect(await vault.buildCatalogue())
        try phone.drive.movedElsewhere(phone.drive.b, to: phone.drive.a)
        let seq = phone.next()
        phone.feed.show(phone.drive.b, at: seq)
        // As a listing leaves it.
        let listed = try await vault.open(phone.drive.nodes[phone.drive.b]!.sequenced(seq), replacing: true)
        #expect(listed.node.parentId == phone.drive.a)
        await vault.listenForPhotoNews()
        _ = try await vault.sync()
        #expect(await vault.isAllPhotoNews())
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

        try other(phone, "ALTER TABLE photo_index RENAME COLUMN bytes TO away")
        let second = try await phone.start()
        let again = await keeper(second, phone)
        #expect(await second.buildCatalogue())
        try await Task.sleep(for: .milliseconds(80))
        #expect(await again.index == nil)
        try other(phone, "ALTER TABLE photo_index RENAME COLUMN away TO bytes")
        #expect(try phone.kept() == kept)
        #expect(await settles(again, on: [one]) == [one])
    }

    /* One that is another account's, or damaged, is none: all of it is read again. */
    @Test func aKeptIndexThatDoesntOpenIsReadAnew() async throws {
        let phone = try Phone()
        let one = try phone.picture("one.jpg", in: phone.drive.a, taken: Self.noon)
        let vault = try await phone.start()
        #expect(await vault.keepPhotoIndex(try vault.openedPhotos(), Data(repeating: 7, count: 500)))
        let keeper = await keeper(vault, phone)
        #expect(await vault.buildCatalogue())
        #expect(await settles(keeper, on: [one]) == [one])
    }

    /*
     * The index is written while the session ends, the drive is refused or Photos is switched off. Fails if it is kept all the
     * same: it would stay on a phone somebody signed out of, or be drawn from at the next start.
     */
    @Test(arguments: ["signed out", "suspended", "closed", "refused by Files", "switched off"]) func anIndexWrittenTooLateIsNotKept(meanwhile: String) async throws {
        try await CatalogueFeedTests().sessions {
            let phone = try Phone()
            let vault = try await phone.start()
            let book = try await vault.openedPhotos()
            #expect(await vault.keepPhotoIndex(book, Data([1])))
            // The folders photos are backed up to, which it goes by, come and go with it.
            #expect(await vault.keepPhotoFolders(book, []))
            switch meanwhile {
            case "signed out":
                TemporaryCopies.endAccount(phone.session)
                #expect(try #require(Mirror(url: phone.mirror)).wipe())
            case "suspended": SessionVerdicts.suspend(phone.drive.session)
            case "closed": vault.close()
            case "refused by Files": #expect(try #require(Mirror(url: phone.mirror)).forgetDrive(phone.drive.workspace, document: "workspace:"))
            default:
                phone.on = false
                try await vault.keepPhotos { _ in }
            }
            #expect(await !vault.keepPhotoIndex(book, Data([2])))
            #expect(await !vault.keepPhotoFolders(book, []))
            // A session that only ended here leaves what there is to the next one.
            #expect(try phone.kept() == (["suspended", "closed"].contains(meanwhile) ? Data([1]) : nil))
            #expect(try (#require(Mirror(url: phone.mirror)).document(Mirror.photoFoldersKey(phone.drive.session.userId)) != nil) == ["suspended", "closed"].contains(meanwhile))
        }
    }

    /* Larger than a part, and smaller after that: read back as it was written. */
    @Test func theWholeIndexComesBack() async throws {
        let phone = try Phone()
        let vault = try await phone.start()
        let book = try await vault.openedPhotos()
        for size in [2_500_000, 1_000_000, 7] {
            let sealed = Data((0 ..< size).map { UInt8(truncatingIfNeeded: $0 / 1_000 &+ $0) })
            #expect(await vault.keepPhotoIndex(book, sealed))
            #expect(try phone.kept() == sealed)
        }
    }

    /* The server refuses the drive, and says so to the app or to Files: its photos go from the screen and from the disk. */
    @Test(arguments: [false, true]) func aRefusedDrivesPhotosGo(heardByFiles: Bool) async throws {
        let phone = try Phone()
        let one = try phone.picture("one.jpg", in: phone.drive.a, taken: Self.noon)
        let vault = try await phone.start()
        let keeper = await keeper(vault, phone)
        #expect(await vault.buildCatalogue())
        #expect(await settles(keeper, on: [one]) == [one])
        #expect(await isKept(phone) != nil)
        phone.feed.refusing = true
        if heardByFiles {
            #expect(try #require(Mirror(url: phone.mirror)).forgetDrive(phone.drive.workspace, document: "workspace:"))
            // Whatever changes next.
            keeper.hear()
        } else {
            await #expect(throws: DriveAPIError.self) { try await vault.sync() }
        }
        #expect(try phone.kept() == nil)
        #expect(await settles(keeper, on: []) == [])
        try await Task.sleep(for: .milliseconds(50))
        #expect(try phone.kept() == nil)
    }

    /*
     * A photo's row for the page's pictures and for opening it. Fails if one that was replaced opens under its old picture, or if a
     * drive that Files heard refused is still looked into; or if one beside an open photo isn't found with its newer version, or
     * is found in the Trash.
     */
    @Test func aPhotoOpensOnlyAsItWasDrawnAndFromADriveThatStands() async throws {
        let phone = try Phone()
        var all: [String] = []
        for n in 0 ..< 3 { all.append(try phone.picture("\(n).jpg", in: phone.drive.a, taken: Self.noon - Int64(n) * Self.day)) }
        let vault = try await phone.start()
        let keeper = await keeper(vault, phone)
        #expect(await vault.buildCatalogue())
        #expect(await settles(keeper, on: all) == all)
        let index = try #require(await keeper.index)
        let drawn = photoTimeline(spaces: [PhotoSpace(index: index, ownOnly: false)], zone: []).photos(first: 0, count: 9)
        #expect(await vault.now(drawn[0]) == "there")

        var replaced = drawn[1]
        replaced.versionId = UUID().uuidString.lowercased()
        #expect(await vault.now(replaced) == "gone")
        #expect(await vault.now(all[1], nil) == "there")
        phone.change(all[2], trashedAt: "2026-01-01T00:00:00.000Z")
        _ = try await vault.sync()
        #expect(await vault.now(drawn[2]) == "gone")
        #expect(await vault.now(all[2], nil) == "gone")

        #expect(try #require(Mirror(url: phone.mirror)).forgetDrive(phone.drive.workspace, document: "workspace:"))
        #expect(await vault.now(all[0], nil) == "unread")
        #expect(await vault.now(drawn[0]) == "unread")
    }

    /* The same where it is the opening of one photo that finds the refusal out. */
    @Test func aPhotoOfARefusedDriveDoesntOpen() async throws {
        let phone = try Phone()
        let one = try phone.picture("one.jpg", in: phone.drive.a, taken: Self.noon)
        let vault = try await phone.start()
        let keeper = await keeper(vault, phone)
        #expect(await vault.buildCatalogue())
        #expect(await settles(keeper, on: [one]) == [one])
        let index = try #require(await keeper.index)
        let drawn = photoTimeline(spaces: [PhotoSpace(index: index, ownOnly: false)], zone: []).photos(first: 0, count: 9)
        #expect(try #require(Mirror(url: phone.mirror)).forgetDrive(phone.drive.workspace, document: "workspace:"))
        #expect(await vault.now(drawn[0]) == "unread")
    }

    /*
     * "No photos yet" waits for what the keeper says of this. Fails if it says all was read while some still waits its turn, or
     * never, because of one that can't be read just now. The others come all the same, though it is asked for before them.
     */
    @Test(arguments: [(oneIsAway: false, first: false), (true, false), (true, true)]) func itIsWholeOnceEverythingThatCanBeWasRead(oneIsAway: Bool, first: Bool) async throws {
        let phone = try Phone()
        // The one its value is asked for last, or first.
        let last = try phone.drive.picture("last.jpg", in: phone.drive.a, taken: Self.noon + Self.day, modified: first ? "2021-05-01T00:00:00.000Z" : "2019-05-01T00:00:00.000Z")
        phone.feed.show(last, at: phone.next())
        var all = [last]
        for n in 0 ..< 3 { all.append(try phone.picture("\(n).jpg", in: phone.drive.a, taken: Self.noon - Int64(n) * Self.day)) }
        let vault = try await phone.start()
        #expect(await vault.buildCatalogue())
        let said = Said()
        let pace = Self.quick { pace in
            pace.rows = 500
            // Handed over, and let go of to be read again before its value was.
            if oneIsAway { pace.between = { [space = phone.drive.workspace] in _ = await vault.takeAway(last, of: space) } }
        }
        let keeper = PhotoKeeper(space: phone.drive.workspace, vault: vault, pace: pace) { said.add($0) }
        await vault.begin(keeper)
        await keeper.start()
        for _ in 0 ..< 1_000 where said.whole == nil { try await Task.sleep(for: .milliseconds(5)) }
        let whole = try #require(said.whole)
        let wanted = oneIsAway ? Array(all.dropFirst()) : all
        #expect(await settles(keeper, on: wanted) == wanted)
        // Each value that is read is another revision.
        #expect(await keeper.index?.progress().revision == whole.revision)
        await keeper.stop()
    }

    /* The row its value couldn't be read of is back. Fails if the photo is passed over from then on, until the next start. */
    @Test func whatCouldntBeReadIsReadOnceItIsBack() async throws {
        let phone = try Phone()
        let one = try phone.picture("one.jpg", in: phone.drive.a, taken: Self.noon)
        let vault = try await phone.start()
        #expect(await vault.buildCatalogue())
        let row = try #require(await vault.takeAway(one, of: phone.drive.workspace))
        await vault.putBack(row)
        let said = Said()
        let pace = Self.quick { pace in
            // All at once, so that it is let go of after it was handed over.
            pace.rows = 500
            pace.between = { [space = phone.drive.workspace] in if phone.isFirst() { _ = await vault.takeAway(one, of: space) } }
        }
        let keeper = PhotoKeeper(space: phone.drive.workspace, vault: vault, pace: pace) { said.add($0) }
        await vault.begin(keeper)
        await keeper.start()
        for _ in 0 ..< 1_000 where said.whole == nil { try await Task.sleep(for: .milliseconds(5)) }
        #expect(said.whole != nil)
        #expect(await ids(keeper) == [])
        await vault.putBack(row)
        #expect(await settles(keeper, on: [one]) == [one])
        await keeper.stop()
    }

    /*
     * Another process is writing as the drive is refused, so its copy stays for now. Fails if the photos are drawn again from
     * the index that is still there, or if it isn't gone once the disk lets go.
     */
    @Test func aRefusedDrivesPhotosArentReadAgainWhileTheyAreStillThere() async throws {
        let phone = try Phone()
        let one = try phone.picture("one.jpg", in: phone.drive.a, taken: Self.noon)
        let vault = try await phone.start()
        let keeper = await keeper(vault, phone)
        #expect(await vault.buildCatalogue())
        #expect(await settles(keeper, on: [one]) == [one])
        #expect(await isKept(phone) != nil)
        let files = try #require(Mirror(url: phone.mirror))
        #expect(files.exec("BEGIN IMMEDIATE"))
        phone.feed.refusing = true
        await #expect(throws: DriveAPIError.self) { try await vault.sync() }
        for _ in 0 ..< 200 where await keeper.index != nil { try await Task.sleep(for: .milliseconds(5)) }
        #expect(await ids(keeper) == nil)
        #expect(try phone.kept() != nil)
        #expect(files.exec("COMMIT"))
        #expect(await settles(keeper, on: []) == [])
        #expect(try phone.kept() == nil)
    }

    /*
     * The server says the account's drive is another one than the copy kept here. Fails if the keeper goes on with the old
     * drive's index: its photos stay on the screen, and the new one's are kept as the old one's.
     */
    @Test func anotherDriveHasPhotosOfItsOwn() async throws {
        let copy = try await CatalogueFeedTests().openable()
        let (feed, server) = (copy.feed, copy.feed.drive)
        let one = try server.picture("one.jpg", in: server.a, taken: Self.noon)
        feed.show(one, at: 200)
        server.intercept = { _, parts, _ in if parts.last == "workspace" { throw URLError(.notConnectedToInternet) } else { nil } }
        let vault = try await CatalogueFeedTests().launched(copy)
        try await vault.photosAreOn()
        let keeper = try #require(await vault.keptPhotos { _ in })
        #expect(await vault.buildCatalogue())
        #expect(await settles(keeper, on: [one]) == [one])

        let another = UUID().uuidString.lowercased()
        let grant = try workspaceGrantCreate(userId: server.session.userId, accountKey: copy.accountKey, workspaceId: another, keyVersion: 1)
        let view = WorkspaceView(workspaceId: another, changeSeq: nil, grant: CatalogueFeedTests.view(server, grant).grant, root: copy.current.root)
        server.intercept = { _, parts, _ in parts.last == "workspace" ? (200, try JSONSerialization.jsonObject(with: JSONEncoder().encode(view))) : nil }
        await vault.confirmWorkspace()?.value
        #expect(await settles(keeper, on: []) == [])
        #expect(await keeper.book?.space == another)
    }

    /* The session ended, whoever closed its vault: the photos leave memory, and the keeper asks nothing more. */
    @Test func anEndedVaultLetsGoOfThePhotosAndLeavesTheDiskAlone() async throws {
        let phone = try Phone()
        let one = try phone.picture("one.jpg", in: phone.drive.a, taken: Self.noon)
        let vault = try await phone.start()
        let keeper = await keeper(vault, phone)
        #expect(await vault.buildCatalogue())
        #expect(await settles(keeper, on: [one]) == [one])
        #expect(await isKept(phone) != nil)
        vault.close()
        for _ in 0 ..< 1_000 where await keeper.index != nil { try await Task.sleep(for: .milliseconds(5)) }
        #expect(await keeper.index == nil)
        #expect(await vault.photoKeeper == nil)
        #expect(try phone.kept() != nil)
        await #expect(throws: SessionOver.self) { try await vault.keepPhotos { _ in } }
        #expect(await vault.photoKeeper == nil)
    }

    /* The photos are there while the server hasn't answered yet, however long it takes. */
    @Test func whatWasKeptIsThereWhileTheServerIsStillAsked() async throws {
        let phone = try Phone()
        let one = try phone.picture("one.jpg", in: phone.drive.a, taken: Self.noon)
        let first = try await phone.start()
        let begun = await keeper(first, phone)
        #expect(await first.buildCatalogue())
        #expect(await settles(begun, on: [one]) == [one])
        await begun.keepNow()
        await begun.stop()

        let second = try await phone.start()
        phone.drive.intercept = { _, parts, _ in Issue.record("asked for \(parts.last ?? "")"); return nil }
        let keeper = try #require(await second.keptPhotos { _ in })
        #expect(await settles(keeper, on: [one]) == [one])
    }

    /* Fails if every photo put in the Trash here has the keeper go through the whole drive. */
    @Test func aPhotoPutInTheTrashHereIsNewsOfItAlone() async throws {
        let phone = try Phone()
        let one = try phone.picture("one.jpg", in: phone.drive.a, taken: Self.noon)
        let vault = try await phone.start()
        #expect(await vault.buildCatalogue())
        await vault.listenForPhotoNews()
        await vault.remove(NodeRef(workspaceId: phone.drive.workspace, nodeId: one), as: .trashed)
        #expect(await !vault.isAllPhotoNews())
        await vault.remove(NodeRef(workspaceId: phone.drive.workspace, nodeId: phone.drive.a), as: .trashed)
        #expect(await vault.isAllPhotoNews())
    }

    /*
     * Photos switched off and on again: the first keeper may still be about to ask what changed. Fails if it takes the news the
     * second one needs, whose page then stays empty until the next start.
     */
    @Test func aStoppedKeeperTakesNoNewsFromTheNext() async throws {
        let phone = try Phone()
        let vault = try await phone.start()
        #expect(await vault.buildCatalogue())
        let keepers = (0 ..< 2).map { _ in PhotoKeeper(space: phone.drive.workspace, vault: vault) { _ in } }
        for keeper in keepers { await vault.begin(keeper) }
        let life = await vault.photoLife
        #expect(await vault.takePhotoNews(keepers[0], life: life) == nil)
        #expect(await vault.takePhotoNews(keepers[1], life: life)?.all == true)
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
        #expect(try phone.kept() == nil)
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

    /* Another phone begins to back up to a folder: no row changes with it. Fails if its pictures wait for one that does. */
    @Test func aFolderBackedUpToSinceIsHeardOfWithASyncThatBringsNothing() async throws {
        let phone = try Phone()
        let plain = try phone.picture("screen.png", in: phone.drive.a, taken: nil)
        let record = BackupRecordTests.Served(phone.drive)
        let vault = try await phone.start()
        await vault.useTestDevice(UUID().uuidString.lowercased())
        let keeper = await keeper(vault, phone, pace: Self.quick { $0.backup = .zero })
        #expect(await vault.buildCatalogue())
        for _ in 0 ..< 1_000 where record.reads == 0 { try await Task.sleep(for: .milliseconds(5)) }
        #expect(await ids(keeper) == [])
        let begun = try record.reading().change(changes: [.start(id: UUID().uuidString.lowercased()), .device(name: "Tablet", to: [BackupPlace(space: phone.drive.workspace, folder: phone.drive.a)])])
        try record.store(try #require(begun.document))
        try await Task.sleep(for: .milliseconds(50))
        _ = try await vault.sync()
        #expect(await settles(keeper, on: [plain]) == [plain])
    }
}
}

/* What a keeper said. */
private final class Said: @unchecked Sendable {
    private let lock = NSLock()
    private var all: [PhotoProgress] = []
    func add(_ progress: PhotoProgress?) { lock.withLock { if let progress { all.append(progress) } } }
    var whole: PhotoProgress? { lock.withLock { all.first(where: \.isWhole) } }
}

extension Vault {
    func now(_ photo: Photo) async -> String { await now(photo.id, photo.versionId) }
    func now(_ id: String, _ version: String?) async -> String {
        switch await photo(id, version: version) {
        case .there: "there"
        case .gone: "gone"
        case .unread: "unread"
        }
    }
    /* As a start finds it where the server had them switched on. */
    func photosAreOn() throws { try mirror?.putPhotos(true, as: "photos-on:\(session.userId)", gate: copyGate(familyWorkspace: nil)) }
    func openedPhotos() throws -> PhotoBook { try openPhotoIndex("") }
    /* As a keeper does, without one that takes them. */
    func listenForPhotoNews() {
        photoNews.wake = {}
        opened.changed = { [photoNews] in photoNews.row($0, was: $1, now: $2) }
    }
    func isAllPhotoNews() -> Bool { photoNews.take().all }
    /* The row of an item that stands in the tree, let go of to be read again; and back. */
    func takeAway(_ id: String, of space: String) -> Opened? {
        defer { opened[NodeRef(workspaceId: space, nodeId: id)] = nil }
        return opened[NodeRef(workspaceId: space, nodeId: id)]
    }
    func putBack(_ row: Opened) { opened[NodeRef(workspaceId: row.node.workspaceId, nodeId: row.id)] = row }
    func useTestDevice(_ id: String) { backupDeviceId = id }
    /* As a key change on this phone leaves the catalogue while it goes on, or a refill that didn't end; and as it is again after it. */
    /* As the tree has them now, whole or not. */
    func photosInTheTree() -> Int { catalogueFeed?.all(standing: .live).filter { item($0)?.name.hasSuffix(".jpg") == true }.count ?? 0 }
    func stopAnswering() { catalogueState = .idle }
    func answerAgain() { catalogueState = .ready }
}
