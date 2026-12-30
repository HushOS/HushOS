import CryptoKit
import Foundation
import HushOSCore
import SQLite3
import Synchronization
import Testing
@testable import HushOSKit

/*
 * The sealed `photo` value (PhotoValue.swift), against the fake Drive server, each opened as a reader opens it: under the
 * content key of the version it stands on. A wrong one sorts a photo on another day, names a place that was removed, or
 * makes backup take a file for one it isn't.
 */
extension OnFakeDrive {
@Suite struct PhotoValueTests {
    private let fixtures = AttributesTests()

    private func ready(_ server: FakeDrive) async throws -> Vault {
        let vault = try await fixtures.readyVault(server)
        try await vault.useMirrorOfItsOwn()
        await vault.adopt(accountKey: try randomBytes(length: 32))
        return vault
    }

    private static func hash(_ bytes: Data) -> String { base64urlEncode(bytes: Data(SHA256.hash(data: bytes))) }
    private static let photo = Checkout.file("e2e/fixtures/images/edit/details/camera.jpg")
    private static let taken = PhotoTaken.local(at: 1_796_055_605_000, offsetMinutes: 60)
    private static let place = PhotoSpot.at(latitudeE6: 51_507_361, longitudeE6: -127_500)

    /* A file of the test's own, which it may change. */
    private func file(_ name: String, _ bytes: Data) throws -> URL {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("photo-" + UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let url = directory.appendingPathComponent(name)
        try bytes.write(to: url)
        return url
    }

    /* Whatever the server's record of `id` says of its photo, whoever sealed it; nil where nothing opens. */
    private func said(_ id: String, _ server: FakeDrive, _ vault: Vault) async throws -> PhotoSaid? {
        let item = try #require(await vault.item(id))
        guard let value = try await fixtures.record(id, server, vault).attributes[photoAttribute()] else { return nil }
        let content = try await vault.openVersion(item).content
        let opened = try photoOpen(value: value, contentKey: content.key, ctx: PhotoContext(workspaceId: item.node.workspaceId, objectId: content.objectId), owner: nil)
        guard case .open(let details, _) = opened else { return nil }
        return details
    }

    private func etags(_ sealed: Vault.SealedUpload) -> [Int: String] {
        Dictionary(uniqueKeysWithValues: (1 ... sealed.partCount).map { ($0, "\"part\"") })
    }

    @Test func aNewFileSaysWhatItsOwnBytesSayAndADocumentIsNoShorter() async throws {
        let server = try FakeDrive()
        let vault = try await ready(server)
        let bytes = try Data(contentsOf: Self.photo)
        let made = try await vault.upload(fileURL: Self.photo, name: "IMG_1.jpg", mime: "image/jpeg", in: server.a, replacing: nil)
        let own = try #require(await vault.ownPhoto(of: made))
        #expect(own.kind == .picture && own.taken == Self.taken && own.place == Self.place && own.fingerprint == Self.hash(bytes))
        #expect(try await said(made.id, server, vault) == own)

        // Empty, a document, and larger than one read: the server must not tell from the record what a file is.
        for (name, bytes) in [("empty", Data()), ("notes.pdf", Data("%PDF".utf8)), ("long.bin", Data(repeating: 7, count: 3 << 20 | 1))] {
            let other = try await vault.upload(fileURL: try file(name, bytes), name: name, mime: name == "notes.pdf" ? "application/pdf" : nil, in: server.a, replacing: nil)
            #expect(await vault.ownPhoto(of: other)?.fingerprint == Self.hash(bytes), "\(name)")
            #expect(other.metadata.attributes[photoAttribute()]?.count == made.metadata.attributes[photoAttribute()]?.count, "\(name)")
        }
    }

    @Test func aNewVersionsRecordSpeaksOfTheNewBytesHereAndAfterARelaunch() async throws {
        let server = try FakeDrive(attributed: true)
        let vault = try await ready(server)
        let g = try #require(await vault.item(server.g))
        let first = try await vault.upload(fileURL: Self.photo, name: "g.txt", mime: "image/jpeg", in: server.b, replacing: g)
        #expect(try await said(server.g, server, vault)?.place == Self.place)

        let next = Data("the place is gone".utf8)
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("sealed-" + UUID().uuidString, isDirectory: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let sealed = try await vault.sealUpload(fileURL: try file("g.jpg", next), name: "g.txt", mime: "image/jpeg", in: server.b, replacing: first, thumbnail: nil, into: directory)
        let kept = try JSONDecoder().decode(Vault.SealedUpload.self, from: JSONEncoder().encode(sealed))
        let relaunched = try await fixtures.readyVault(server)
        _ = try await relaunched.finishUpload(kept, etags: etags(kept))
        let now = try #require(await self.said(server.g, server, relaunched))
        #expect(now.fingerprint == Self.hash(next) && now.place != Self.place && now.taken == .unknown)
    }

    @Test(arguments: [false, true]) func aFileThatChangesOnItsWayIsSentAgainAndSaysNothingItMayNotBe(queued: Bool) async throws {
        let server = try FakeDrive()
        let vault = try await ready(server)
        let before = try Data(contentsOf: Self.photo)
        let url = try file("IMG_1.jpg", before)
        // As long as it was, so that only its bytes tell.
        let after = Data(before.reversed())
        server.intercept = { method, path, _ in
            if method == "POST", path.last == "uploads", server.begins.isEmpty { try after.write(to: url) }
            return nil
        }
        let made: Opened
        if queued {
            let directory = FileManager.default.temporaryDirectory.appendingPathComponent("sealed-" + UUID().uuidString, isDirectory: true)
            defer { try? FileManager.default.removeItem(at: directory) }
            let sealed = try await vault.sealUpload(fileURL: url, name: "IMG_1.jpg", mime: "image/jpeg", in: server.a, replacing: nil, thumbnail: nil, into: directory)
            made = try await vault.finishUpload(sealed, etags: etags(sealed))
        } else {
            made = try await vault.upload(fileURL: url, name: "IMG_1.jpg", mime: "image/jpeg", in: server.a, replacing: nil)
        }
        #expect(server.begins.count == 2 && server.aborted.count == 1 && server.completed.count == 1)
        let own = try #require(await vault.ownPhoto(of: made))
        #expect(own == photoUnread(name: "IMG_1.jpg", mime: "image/jpeg"), "the old bytes' hash, time or place on the new ones")
    }

    /* Queued together, and the app closed between the two going live: one number in both, each said as the half it is. */
    @Test func aLivePhotosHalvesSayOneNumberAlsoAfterARelaunch() async throws {
        let server = try FakeDrive()
        let vault = try await ready(server)
        let halves = PhotoHalf.both(), video = try file("IMG_1.mov", try Data(contentsOf: Checkout.file("e2e/fixtures/media/clip.mov")))
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("sealed-" + UUID().uuidString, isDirectory: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let first = try await vault.sealUpload(fileURL: Self.photo, name: "IMG_1.jpg", mime: "image/jpeg", in: server.a, replacing: nil, thumbnail: nil,
                                               half: halves.picture, into: directory.appendingPathComponent("a"))
        let picture = try await vault.finishUpload(first, etags: etags(first))

        // The video's half as the queue keeps it on disk, sealed by the next launch; its bytes change on the way, which reads it anew.
        let half = try JSONDecoder().decode(PhotoHalf.self, from: JSONEncoder().encode(halves.video))
        let before = try Data(contentsOf: video), begun = server.begins.count
        server.intercept = { method, path, _ in
            if method == "POST", path.last == "uploads", server.begins.count == begun { try Data(before.reversed()).write(to: video) }
            return nil
        }
        let relaunched = try await ready(server)
        let second = try await relaunched.sealUpload(fileURL: video, name: "IMG_1.mov", mime: "video/quicktime", in: server.a, replacing: nil, thumbnail: nil,
                                                     half: half, into: directory.appendingPathComponent("b"))
        let made = try await relaunched.finishUpload(second, etags: etags(second))

        #expect(server.begins.count == begun + 2)
        #expect(try await said(picture.id, server, relaunched)?.pair == .liveStill(id: halves.picture.pair))
        #expect(try await said(made.id, server, relaunched)?.pair == .liveVideo(id: halves.picture.pair))
    }

    /*
     * Sent from here into somebody's shared folder: the picture lands only once its video is at the server too, then the video.
     * A drive with room for the picture alone gets neither, nor when the video's signature doesn't fit, and what the picture
     * reserved is let go; a video over the server's limit doesn't keep its picture out.
     */
    @Test(arguments: [(nil, 2, 0), (402, 0, 1), (400, 0, 1), (413, 1, 0)] as [(Int?, Int, Int)])
    func aLivePhotoSentFromHereLandsWholeOrNotAtAll(refused: Int?, landed: Int, aborted: Int) async throws {
        let server = try FakeDrive()
        let vault = try await ready(server)
        let halves = PhotoHalf.both(), video = try file("IMG_1.mov", try Data(contentsOf: Checkout.file("e2e/fixtures/media/clip.mov")))
        let begun = server.begins.count, completed = Mutex<[Int]>([])
        server.intercept = { method, path, _ in
            guard method == "POST" else { return nil }
            // How many were begun as each landed: the picture may not land before the video is there.
            if path.last == "complete" { completed.withLock { $0.append(server.begins.count - begun) } }
            guard path.last == "uploads", server.begins.count == begun + 1, let refused else { return nil }
            return (refused, ["code": refused == 413 ? "too-large" : "refused", "message": "No."])
        }
        let folder = server.a
        var stopped: Int?
        do {
            let left = try await LivePhoto.send { ready in
                _ = try await vault.upload(fileURL: Self.photo, name: "IMG_1.jpg", mime: "image/jpeg", in: folder, replacing: nil, half: halves.picture, ready: ready)
            } video: { ready in
                _ = try await vault.upload(fileURL: video, name: "IMG_1.mov", mime: "video/quicktime", in: folder, replacing: nil, half: halves.video, ready: ready)
            }
            #expect((left == nil) == (refused == nil))
        } catch DriveAPIError.server(let status, _) { stopped = status }
        #expect(stopped == (refused == 413 ? nil : refused))
        #expect(completed.withLock { $0 } == Array(repeating: refused == nil ? 2 : 1, count: landed))
        #expect(server.aborted.count == aborted)
    }

    @Test func aCopyInTheSameDriveKeepsAValueThatStillOpens() async throws {
        let server = try FakeDrive()
        let vault = try await ready(server)
        let made = try await vault.upload(fileURL: Self.photo, name: "IMG_1.jpg", mime: "image/jpeg", in: server.a, replacing: nil)
        let copy = try await vault.copy(made.id, to: server.b)
        #expect(copy.id != made.id)
        let own = try #require(await vault.ownPhoto(of: copy))
        #expect(own.place == Self.place)
    }

    @Test func aResultSaysItsHashAndAStreamOnlyWhatItIs() async throws {
        let server = try FakeDrive()
        let vault = try await ready(server)
        let bytes = try Data(contentsOf: Self.photo)
        let result = try await vault.uploadResult(bytes, name: "IMG_1 (edited).jpg", mime: "image/jpeg", in: server.a, replacing: nil, startedFrom: nil, signing: (.own, .own))
        let own = try #require(await vault.ownPhoto(of: result))
        #expect(own.fingerprint == Self.hash(bytes) && own.place == Self.place)

        let stream = EntryStream(size: UInt64(bytes.count))
        try stream.write(chunk: bytes)
        stream.finish()
        let streamed = try await vault.uploadStreamed(stream, name: "IMG_2.jpg", mime: "image/jpeg", in: server.a, signing: (.own, .own))
        #expect(await vault.ownPhoto(of: streamed) == photoUnread(name: "IMG_2.jpg", mime: "image/jpeg"))
    }

    @Test func aToolsNewVersionTakesTheOldValueOutOfTheRecordInOneStep() async throws {
        let server = try FakeDrive(attributed: true)
        let vault = try await ready(server)
        let g = try #require(await vault.item(server.g))
        let photo = try await vault.upload(fileURL: Self.photo, name: "g.txt", mime: "image/jpeg", in: server.b, replacing: g)
        let before = try #require(server.nodes[server.g])
        let old = try await vault.openVersion(photo).content
        let value = try #require(photo.metadata.attributes[photoAttribute()])
        #expect(try await said(server.g, server, vault)?.place == Self.place)

        // What "Remove details" saves: the photo without its place.
        let clean = Data("the place is gone".utf8)
        let saved = try await vault.uploadResult(clean, name: photo.name, mime: "image/jpeg", in: server.b, replacing: photo,
                                                 startedFrom: photo.node.currentVersion?.id, signing: (.own, .own))
        let after = try #require(server.nodes[server.g])
        // Put in with the version: no moment, and no lost answer, in which the record still holds the place.
        #expect(server.completedNames.count == 1 && after.metadataVersion == before.metadataVersion + 1)
        let record = try await fixtures.record(server.g, server, vault)
        let now = try #require(record.attributes[photoAttribute()])
        #expect(now != value)
        let opened = try photoOpen(value: now, contentKey: old.key, ctx: PhotoContext(workspaceId: before.workspaceId, objectId: old.objectId), owner: nil)
        if case .open = opened { Issue.record("The version before still speaks through the record.") }
        #expect(await vault.ownPhoto(of: saved)?.fingerprint == Self.hash(clean) && saved.node.metadataVersion == after.metadataVersion)
        // All else as it was, attributes this app doesn't know included.
        #expect(record.name == photo.metadata.name && record.mime == photo.metadata.mime && record.size == photo.metadata.size && record.modified == photo.metadata.modified)
        #expect(record.attributes.filter { $0.key != photoAttribute() } == photo.metadata.attributes.filter { $0.key != photoAttribute() })
        // Noted before it could land, and nothing is owed now that the record came along.
        #expect(await vault.owedPhotos().isEmpty)
    }

    @Test func aSessionsLaterSaveTakesAPicturesRecordAlongAndADocumentsNot() async throws {
        let server = try FakeDrive()
        let vault = try await ready(server)
        // Cropped first, the place still in it; then its details removed, before the editor closes.
        let g = try #require(await vault.item(server.g))
        let cropped = try await vault.uploadResult(try Data(contentsOf: Self.photo), name: g.name, mime: "image/jpeg", in: server.b, replacing: g,
                                                   startedFrom: g.node.currentVersion?.id, signing: (.own, .own), editSession: EditSessionSave(id: "session-1", amends: nil))
        #expect(try await said(server.g, server, vault)?.place == Self.place)
        let clean = Data("the place is gone".utf8)
        let current = try #require(cropped.node.currentVersion?.id)
        _ = try await vault.uploadResult(clean, name: g.name, mime: "image/jpeg", in: server.b, replacing: cropped, startedFrom: current,
                                         signing: (.own, .own), editSession: EditSessionSave(id: "session-1", amends: current))
        let now = try #require(try await said(server.g, server, vault), "the crop's value, its place in it, is still in the record")
        #expect(now.fingerprint == Self.hash(clean) && now.place != Self.place)

        // A video's as well.
        let film = try await vault.uploadResult(Data("a".utf8), name: g.name, mime: "video/mp4", in: server.b, replacing: try #require(await vault.item(server.g)),
                                                startedFrom: server.nodes[server.g]?.currentVersion?.id, signing: (.own, .own),
                                                editSession: EditSessionSave(id: "session-3", amends: nil))
        let first = try #require(film.node.currentVersion?.id)
        _ = try await vault.uploadResult(Data("ab".utf8), name: g.name, mime: "video/mp4", in: server.b, replacing: film, startedFrom: first,
                                         signing: (.own, .own), editSession: EditSessionSave(id: "session-3", amends: first))
        #expect(try await said(server.g, server, vault)?.fingerprint == Self.hash(Data("ab".utf8)))

        // A text file, saved every few seconds while somebody types.
        let f = try #require(await vault.item(server.f))
        let typed = try await vault.uploadResult(Data("a".utf8), name: f.name, mime: "text/plain", in: server.a, replacing: f, startedFrom: f.node.currentVersion?.id,
                                                 signing: (.own, .own), editSession: EditSessionSave(id: "session-2", amends: nil))
        let records = server.completedNames.count
        let version = try #require(typed.node.currentVersion?.id)
        _ = try await vault.uploadResult(Data("ab".utf8), name: f.name, mime: "text/plain", in: server.a, replacing: typed, startedFrom: version,
                                         signing: (.own, .own), editSession: EditSessionSave(id: "session-2", amends: version))
        #expect(server.completedNames.count == records)
    }

    /* A vault that keeps what it owes, over a photo with a place in `server.g`. */
    private func keeping() async throws -> (server: FakeDrive, vault: Vault, photo: Opened) {
        let feed = try FeedServer()
        let server = feed.drive
        FakeDrive.current = server
        FeedServer.current = feed
        let vault = Vault(api: DriveAPI(session: server.session, configuration: FeedServer.configuration), session: server.session, account: CopyEpoch())
        await vault.adopt(workspace: WorkspaceView(workspaceId: server.workspace, changeSeq: nil, grant: nil, root: server.nodes[server.root]), key: server.workspaceKey)
        await vault.adopt(identity: server.identity)
        await vault.adopt(signers: try server.ownerTrusts())
        await vault.withoutPauses()
        await vault.adopt(accountKey: try randomBytes(length: 32))
        let file = AppGroup.temporary.appendingPathComponent("mirror-\(UUID().uuidString).sqlite")
        await vault.useMirror(try #require(Mirror(url: file)), page: 100)
        #expect(await vault.buildCatalogue())
        let g = try #require(try await vault.children(of: server.b).first { $0.id == server.g })
        return (server, vault, try await vault.upload(fileURL: Self.photo, name: "g.txt", mime: "image/jpeg", in: server.b, replacing: g))
    }

    @Test func removingDetailsWithoutKnowingWhomToTrustChangesNothing() async throws {
        let (server, vault, photo) = try await keeping()
        let before = try #require(server.nodes[server.g])
        let begins = server.begins.count
        await vault.forgetSigners()
        let refused = await #expect(throws: SaveUnchecked.self) {
            _ = try await vault.uploadResult(Data("the place is gone".utf8), name: photo.name, mime: "image/jpeg", in: server.b, replacing: photo,
                                             startedFrom: photo.node.currentVersion?.id, signing: (.own, .own))
        }
        // Said as nothing saved, never as a version that may have landed.
        #expect(refused.map { SaveRuns.noAnswer($0) } == false)
        #expect(server.begins.count == begins, "sent, the place still in the file's record")
        #expect(server.nodes[server.g]?.currentVersion?.id == before.currentVersion?.id)
        #expect(await vault.owedPhotos().isEmpty)
    }

    /* `newer`: another version landed before the record could follow, and what is owed speaks of bytes that are gone. */
    @Test(arguments: [false, true]) func aVersionThatWentWithoutItsRecordGetsItOnceTheTrustIsBack(newer: Bool) async throws {
        let (server, vault, photo) = try await keeping()
        // Turned by a quarter, say: other bytes, the same time and place.
        let turned = try Data(contentsOf: Self.photo) + Data([0])
        await vault.forgetSigners()
        let saved = try await vault.uploadResult(turned, name: photo.name, mime: "image/jpeg", in: server.b, replacing: photo,
                                                 startedFrom: photo.node.currentVersion?.id, signing: (.own, .own))
        #expect(server.completedNames.isEmpty && saved.node.metadataVersion == photo.node.metadataVersion)
        #expect(try await said(server.g, server, vault) == nil)
        // Its details removed next: whether the value there says a place can't be told, so nothing is sent either.
        await #expect(throws: SaveUnchecked.self) {
            _ = try await vault.uploadResult(Data("the place is gone".utf8), name: photo.name, mime: "image/jpeg", in: server.b, replacing: saved,
                                             startedFrom: saved.node.currentVersion?.id, signing: (.own, .own))
        }
        #expect(server.nodes[server.g]?.currentVersion?.id == saved.node.currentVersion?.id)
        await vault.payOwedPhotos()
        #expect(await vault.owedPhotos().count == 1, "forgotten while it couldn't be sealed")

        await vault.adopt(signers: try server.ownerTrusts())
        var last = turned
        if newer {
            last = turned + Data([0])
            _ = try await vault.upload(fileURL: try file("g.jpg", last), name: photo.name, mime: "image/jpeg", in: server.b, replacing: saved)
        }
        await vault.payOwedPhotos()
        if newer {
            #expect(await vault.owedPhotos().count == 1)
            await vault.later(OwedPhoto.landsWithin)
            await vault.payOwedPhotos()
        }
        let now = try #require(try await said(server.g, server, vault))
        #expect(now.fingerprint == Self.hash(last) && now.place == Self.place)
        #expect(try await fixtures.record(server.g, server, vault).name == photo.name)
        #expect(await vault.owedPhotos().isEmpty)
        // Paid once.
        let version = server.nodes[server.g]?.metadataVersion
        await vault.payOwedPhotos()
        #expect(server.nodes[server.g]?.metadataVersion == version)
    }

    /* An older app's save left a value that doesn't open, and no note: what it says can't be told, so taking it out isn't done halfway. */
    @Test func aValueNobodyCanReadIsTakenForOneThatSaysAPlace() async throws {
        let (server, vault, photo) = try await keeping()
        await vault.forgetSigners()
        let saved = try await vault.uploadResult(try Data(contentsOf: Self.photo) + Data([0]), name: photo.name, mime: "image/jpeg", in: server.b,
                                                 replacing: photo, startedFrom: photo.node.currentVersion?.id, signing: (.own, .own))
        try await vault.change { _ in [] }
        await #expect(throws: SaveUnchecked.self) {
            _ = try await vault.uploadResult(Data("the place is gone".utf8), name: photo.name, mime: "image/jpeg", in: server.b, replacing: saved,
                                             startedFrom: saved.node.currentVersion?.id, signing: (.own, .own))
        }
        #expect(server.nodes[server.g]?.currentVersion?.id == saved.node.currentVersion?.id)
    }

    /* A picture that never said when or where, turned twice while the trust is out: nothing is taken out, so nothing is refused. */
    @Test func aPictureWithoutDetailsIsSavedTwiceWithoutTheTrust() async throws {
        let (server, vault, photo) = try await keeping()
        var item = try await vault.upload(fileURL: try file("g.jpg", Data("a".utf8)), name: photo.name, mime: "image/jpeg", in: server.b, replacing: photo)
        await vault.forgetSigners()
        for bytes in ["ab", "abc"] {
            item = try await vault.uploadResult(Data(bytes.utf8), name: item.name, mime: "image/jpeg", in: server.b, replacing: item,
                                                startedFrom: item.node.currentVersion?.id, signing: (.own, .own))
        }
        await vault.adopt(signers: try server.ownerTrusts())
        await vault.payOwedPhotos()
        #expect(try await said(server.g, server, vault)?.fingerprint == Self.hash(Data("abc".utf8)))
    }

    /* A text file's first save went without its record: the next of the session, which brings none otherwise, takes it along. */
    @Test func aRecordStillOwedGoesWithTheSessionsNextSave() async throws {
        let (server, vault, _) = try await keeping()
        let f = try #require(try await vault.children(of: server.a).first { $0.id == server.f })
        await vault.forgetSigners()
        let typed = try await vault.uploadResult(Data("a".utf8), name: f.name, mime: "text/plain", in: server.a, replacing: f, startedFrom: f.node.currentVersion?.id,
                                                 signing: (.own, .own), editSession: EditSessionSave(id: "session-1", amends: nil))
        #expect(server.completedNames.isEmpty)
        await vault.adopt(signers: try server.ownerTrusts())
        let version = try #require(typed.node.currentVersion?.id)
        _ = try await vault.uploadResult(Data("ab".utf8), name: f.name, mime: "text/plain", in: server.a, replacing: typed, startedFrom: version,
                                         signing: (.own, .own), editSession: EditSessionSave(id: "session-1", amends: version))
        #expect(try await said(server.f, server, vault)?.fingerprint == Self.hash(Data("ab".utf8)))
        // Nothing is owed any more, so the saves after it bring none again.
        #expect(await vault.owedPhotos().isEmpty)
    }

    /* Removed with its record in one step: nothing is owed, so no second record goes out. */
    @Test func aRecordThatLandedIsNotSentAgain() async throws {
        let (server, vault, photo) = try await keeping()
        _ = try await vault.uploadResult(Data("the place is gone".utf8), name: photo.name, mime: "image/jpeg", in: server.b, replacing: photo,
                                         startedFrom: photo.node.currentVersion?.id, signing: (.own, .own))
        let version = server.nodes[server.g]?.metadataVersion
        await vault.payOwedPhotos()
        #expect(server.nodes[server.g]?.metadataVersion == version)
        #expect(await vault.owedPhotos().isEmpty)
    }

    /* The server left the record as it was: what was taken out of the photo goes with the next sync. */
    @Test func detailsTheServerLeftInTheRecordGoWithTheNextSync() async throws {
        let (server, vault, photo) = try await keeping()
        server.keepsNames = true
        let clean = Data("the place is gone".utf8)
        _ = try await vault.uploadResult(clean, name: photo.name, mime: "image/jpeg", in: server.b, replacing: photo,
                                         startedFrom: photo.node.currentVersion?.id, signing: (.own, .own))
        #expect(server.nodes[server.g]?.metadataVersion == photo.node.metadataVersion)
        // Refused for now, by a manager's pause or because a second step is due: it waits.
        for code in ["held", "forbidden"] {
            server.intercept = { _, path, _ in path.last == "metadata" ? (403, ["code": code, "message": "Not now."]) : nil }
            await vault.payOwedPhotos()
            #expect(await vault.owedPhotos().count == 1, "\(code)")
        }
        server.intercept = nil
        let owed = try #require(await vault.owedPhotos().first)
        await vault.payOwedPhotos()
        #expect(try await said(server.g, server, vault)?.fingerprint == Self.hash(clean))
        #expect(await vault.owedPhotos().isEmpty)
        // The app ended after the record landed and before its note was dropped: the same one isn't sealed a second time.
        let version = server.nodes[server.g]?.metadataVersion
        try await vault.owe(owed)
        await vault.payOwedPhotos()
        #expect(server.nodes[server.g]?.metadataVersion == version)
        #expect(await vault.owedPhotos().isEmpty)
    }

    /*
     * The disk is full as a version goes out that would leave its record owed. Fails if the version lands and nobody notes what
     * its record still needs, or if its upload goes on holding room.
     */
    @Test func aVersionWhoseNoteCantBeKeptDoesNotLand() async throws {
        let (server, vault, photo) = try await keeping()
        let before = try #require(server.nodes[server.g]?.currentVersion?.id)
        nonisolated(unsafe) var letGo = 0
        server.intercept = { _, path, _ in
            if path.last == "abort" { letGo += 1 }
            return nil
        }
        await vault.forgetSigners()
        try await vault.refuseNotes(true)
        let turned = try Data(contentsOf: Self.photo) + Data([0])
        nonisolated(unsafe) var completing = false
        await #expect(throws: Mirror.PhotosUnkept.self) {
            _ = try await vault.uploadResult(turned, name: photo.name, mime: "image/jpeg", in: server.b, replacing: photo,
                                             startedFrom: before, signing: (.own, .own), onCompleting: { _ in completing = true })
        }
        #expect(server.nodes[server.g]?.currentVersion?.id == before && letGo == 1)
        #expect(!completing, "said to be on its way, so a run would take it for one that may land yet")

        try await vault.refuseNotes(false)
        _ = try await vault.uploadResult(turned, name: photo.name, mime: "image/jpeg", in: server.b, replacing: photo, startedFrom: before, signing: (.own, .own))
        await vault.adopt(signers: try server.ownerTrusts())
        await vault.payOwedPhotos()
        #expect(try await said(server.g, server, vault)?.fingerprint == Self.hash(turned))
    }

    /*
     * The phone's database didn't open. Fails if a version that needs a note lands without one, if it isn't opened once more for
     * it, if the syncs until the next launch pay nothing, or if the note of the version before it is left behind.
     */
    @Test func aVersionWithoutAPlaceForItsNoteDoesNotLand() async throws {
        let (server, vault, photo) = try await keeping()
        let url = try #require(await vault.mirrorFile), before = photo.node.currentVersion?.id
        try await vault.owe(OwedPhoto(photo))
        await vault.forgetSigners()
        let turned = try Data(contentsOf: Self.photo) + Data([0])
        func save() async throws {
            _ = try await vault.uploadResult(turned, name: photo.name, mime: "image/jpeg", in: server.b, replacing: photo, startedFrom: before, signing: (.own, .own))
        }
        await vault.mirrorDidNotOpen { nil }
        await #expect(throws: Mirror.PhotosUnkept.self) { try await save() }
        #expect(server.nodes[server.g]?.currentVersion?.id == before)
        await vault.mirrorDidNotOpen { Mirror(url: url) }
        try await save()
        #expect(OwedPhoto.read(Mirror(url: url)?.document("photo-owed:\(server.session.userId)")).map(\.versionId) == [server.nodes[server.g]?.currentVersion?.id])
        await vault.adopt(signers: try server.ownerTrusts())
        _ = try await vault.sync()
        #expect(try await said(server.g, server, vault)?.fingerprint == Self.hash(turned))
        #expect(await vault.owedPhotos().isEmpty)
    }

    /*
     * A completion without an answer, and the next one is refused. `landed`: the first made the version, whose record is still
     * to come. Fails if its note is taken for one of a save that never lands, or is left behind where the upload was let go of.
     */
    @Test(arguments: [false, true]) func aRefusalAfterAnAnswerThatNeverCameDropsNoNoteThatCounts(landed: Bool) async throws {
        let (server, vault, photo) = try await keeping()
        await vault.forgetSigners()
        let turned = try Data(contentsOf: Self.photo) + Data([0]), url = try file("g.jpg", turned)
        nonisolated(unsafe) var sent = 0
        server.intercept = { _, path, _ in
            // Nor does the abort say that it landed: this person may no longer ask.
            if path.last == "abort", landed { return (403, ["code": "forbidden", "message": "You can only view this."]) }
            guard path.last == "complete" else { return nil }
            sent += 1
            if sent == 1 { if landed { return nil } else { throw URLError(.networkConnectionLost) } }
            return (403, ["code": "forbidden", "message": "You can only view this."])
        }
        server.afterAnswer = { _, path in if path.last == "complete" { throw URLError(.networkConnectionLost) } }
        await #expect(throws: DriveAPIError.self) {
            _ = try await vault.upload(source: .file(url), name: photo.name, mime: "image/jpeg", in: server.b, replacing: photo, thumbnail: nil, signing: (.own, .own),
                                       attributes: [:], moveOf: nil, expected: .some(photo.node.currentVersion?.id), keepName: true, progress: { _ in }, settles: true)
        }
        #expect(sent == 2)
        (server.intercept, server.afterAnswer) = (nil, nil)
        #expect(await vault.owedPhotos().count == (landed ? 1 : 0))
        guard landed else { return }
        // The feed says that it landed.
        FeedServer.current?.show(server.g, at: 50)
        await vault.adopt(signers: try server.ownerTrusts())
        _ = try await vault.sync()
        await vault.payOwedPhotos()
        #expect(try await said(server.g, server, vault)?.fingerprint == Self.hash(turned))
    }

    /*
     * The phone's database didn't open, and a save lands without this phone hearing so: no answer, a page in front of the
     * server that answers it and its abort (with a 404, a 400, or a 200 for the abort), or a no while the abort says that it
     * landed or is finishing. Fails if the note is dropped then, or later because the row here is still the one from before.
     */
    @Test(arguments: ["no answer", "404 409", "404 404", "404 200", "400 404", "400 no", "404 no", "no 409", "no 404", "no finishing"]) func aSaveThatLandedUnheardIsStillPaid(answer: String) async throws {
        let (server, vault, photo) = try await keeping()
        let url = try #require(await vault.mirrorFile)
        await vault.mirrorDidNotOpen { Mirror(url: url) }
        await vault.forgetSigners()
        let turned = try Data(contentsOf: Self.photo) + Data([0])
        server.intercept = { method, path, body in
            if path.last == "abort" {
                if answer == "no finishing" { return (409, ["code": "conflict", "message": "This upload is finishing.", "data": ["upload": "completing"]]) }
                if answer.hasSuffix("no") { return (403, ["code": "forbidden", "message": "You can only view this."]) }
                return answer.hasSuffix("409") ? nil : (answer.hasSuffix("200") ? 200 : 404, [String: Any]())
            }
            guard path.last == "complete" else { return nil }
            #expect(try server.answerLater(method, parts: path, body: JSONSerialization.data(withJSONObject: body)).0 == 200)
            if answer == "no answer" { throw URLError(.networkConnectionLost) }
            return answer.hasPrefix("no ") ? (403, ["code": "forbidden", "message": "You can only view this."]) : (answer.hasPrefix("400") ? 400 : 404, ["code": "BadRequest", "message": "Bad request."])
        }
        await #expect(throws: DriveAPIError.self) {
            _ = try await vault.uploadResult(turned, name: photo.name, mime: "image/jpeg", in: server.b, replacing: photo, startedFrom: photo.node.currentVersion?.id, signing: (.own, .own))
        }
        server.intercept = nil
        let landed = try #require(server.nodes[server.g]?.currentVersion?.id)
        #expect(landed != photo.node.currentVersion?.id)
        #expect(await vault.owedPhotos().map(\.versionId) == [landed])

        await vault.adopt(signers: try server.ownerTrusts())
        await vault.later(OwedPhoto.landsWithin + 1)
        #expect(await vault.trustedRow(photo.ref)?.node.currentVersion?.id == photo.node.currentVersion?.id)
        _ = try await vault.sync()
        #expect(await vault.owedPhotos().map(\.versionId) == [landed])
        // Its folder read again: what landed is here now.
        _ = try await vault.openListing(of: server.b)
        _ = try await vault.sync()
        #expect(try await said(server.g, server, vault)?.fingerprint == Self.hash(turned))
        #expect(await vault.owedPhotos().isEmpty)
    }

    /*
     * A save the server refuses, its note written. Fails if the server is asked again after it let go of the upload, or if a save
     * run isn't told that nobody knows whether it did. The note goes with the server's word, also where this person may no longer ask.
     */
    @Test(arguments: [[200], [403, 403], [503, 503], [503, 200], [503, 403]]) func aRefusedSaveLetsGoOfItsUpload(answers: [Int]) async throws {
        let (server, vault, photo) = try await keeping()
        await vault.forgetSigners()
        nonisolated(unsafe) var aborts = 0
        server.intercept = { _, path, _ in
            if path.last == "abort" {
                let abort = answers[min(aborts, answers.count - 1)]
                aborts += 1
                return abort == 200 ? nil : (abort, abort == 403 ? ["code": "forbidden", "message": "You can only view this."] : ["message": "Down."])
            }
            return path.last == "complete" ? (409, ["code": "stale", "message": "This item changed. Refresh and try again."]) : nil
        }
        let bytes = try Data(contentsOf: Self.photo) + Data([0])
        do {
            _ = try await vault.uploadResult(bytes, name: photo.name, mime: "image/jpeg", in: server.b, replacing: photo, startedFrom: photo.node.currentVersion?.id, signing: (.own, .own))
            Issue.record("a refused save landed")
        } catch let rekeyed as SaveRekeyed {
            #expect((rekeyed.unreleased == nil) == (answers.last != 503))
        }
        #expect(aborts == answers.count)
        #expect(await vault.owedPhotos().isEmpty == (answers.last != 503))
    }

    /*
     * Nobody could say what became of a refused save's upload, and the save run asks again as it cleans up. Fails if the note stays
     * once the server let go of it, or has none it refused; or if it goes though the save may have landed.
     */
    @Test(arguments: [("stale", 200, false), ("stale", 403, false), ("stale", 503, true), ("Bad gateway", 200, false), ("Bad gateway", 403, true)])
    func aCleanUpThatHearsOfTheReleaseTakesTheNote(complete: String, abort: Int, stays: Bool) async throws {
        let (server, vault, photo) = try await keeping()
        await vault.forgetSigners()
        nonisolated(unsafe) var later = false
        nonisolated(unsafe) var upload: String?
        server.intercept = { _, path, _ in
            if path.last == "abort" {
                let answer = later ? abort : 503
                return answer == 200 ? nil : (answer, answer == 403 ? ["code": "forbidden", "message": "You can only view this."] : ["message": "Down."])
            }
            return path.last == "complete" ? complete == "stale" ? (409, ["code": "stale", "message": "This item changed."]) : (502, ["message": complete]) : nil
        }
        let bytes = try Data(contentsOf: Self.photo) + Data([0])
        await #expect(throws: (any Error).self) {
            _ = try await vault.uploadResult(bytes, name: photo.name, mime: "image/jpeg", in: server.b, replacing: photo, startedFrom: photo.node.currentVersion?.id,
                                             signing: (.own, .own), onCompleting: { upload = $0 })
        }
        #expect(await vault.owedPhotos().count == 1)
        later = true
        _ = await vault.abortUpload(try #require(upload), in: server.workspace) { true }
        #expect(await vault.owedPhotos().isEmpty != stays)
    }

    /* Another session has taken this one's place, and the phone's database didn't open. Fails if a sync still asks the server anything. */
    @Test func aSessionThatIsOverPaysNothing() async throws {
        let (server, vault, photo) = try await keeping()
        let url = try #require(await vault.mirrorFile)
        await vault.mirrorDidNotOpen { Mirror(url: url) }
        try await vault.owe(OwedPhoto(photo))
        vault.signOutHere()
        nonisolated(unsafe) var asked = 0
        server.onRequest = { _ in asked += 1 }
        await #expect(throws: CancellationError.self) { _ = try await vault.sync() }
        #expect(asked == 0)
    }

    /* The last look on this phone refuses the save, its note already written, and nothing goes out. Fails if the note stays, whatever becomes of the upload. */
    @Test func aSaveRefusedOnThePhoneLeavesNoNote() async throws {
        let (server, vault, photo) = try await keeping()
        await vault.forgetSigners()
        nonisolated(unsafe) var completing = false
        nonisolated(unsafe) var asked = false
        vault.api.writeGate.set { _ in if completing { throw GuardError.unsaved } }
        server.intercept = { _, path, _ in
            if path.last == "complete" { asked = true }
            return path.last == "abort" ? (503, ["message": "Down."]) : nil
        }
        let bytes = try Data(contentsOf: Self.photo) + Data([0])
        await #expect(throws: GuardError.unsaved) {
            _ = try await vault.uploadResult(bytes, name: photo.name, mime: "image/jpeg", in: server.b, replacing: photo, startedFrom: photo.node.currentVersion?.id,
                                             signing: (.own, .own), onCompleting: { _ in completing = true })
        }
        #expect(!asked)
        #expect(await vault.owedPhotos().isEmpty)
    }

    /*
     * While the answer to one save is on its way another vault notes what the next version is owed, and the same id stands for a
     * file of another drive. Fails if the answer takes either for a note of the versions before it, or leaves one of those.
     */
    @Test(arguments: [false, true]) func anAnswerDropsOnlyWhatItsSaveReplaced(withRecord: Bool) async throws {
        let (server, vault, photo) = try await keeping()
        let url = try #require(await vault.mirrorFile), before = OwedPhoto(photo)
        let elsewhere = OwedPhoto(workspaceId: "elsewhere", nodeId: photo.id, versionId: before.versionId, value: "sealed", at: Date())
        for one in [before, elsewhere] { try await vault.owe(one) }
        if !withRecord { await vault.forgetSigners() }
        let next = OwedPhoto(photo, version: "the next one"), key = "photo-owed:\(server.session.userId)"
        server.intercept = { _, path, _ in
            guard path.last == "complete" else { return nil }
            #expect(throws: Never.self) {
                let other = try #require(Mirror(url: url))
                try other.putDocument(key, JSONEncoder().encode(OwedPhoto.read(other.document(key)) + [next]), gate: TemporaryCopies.copyGate(familyWorkspace: nil, account: CopyEpoch()))
            }
            return nil
        }
        let bytes = withRecord ? Data("the place is gone".utf8) : try Data(contentsOf: Self.photo) + Data([0])
        let saved = try await vault.uploadResult(bytes, name: photo.name, mime: "image/jpeg", in: server.b, replacing: photo, startedFrom: before.versionId, signing: (.own, .own))
        let own = withRecord ? [] : [try #require(saved.node.currentVersion?.id)]
        #expect(await vault.owedPhotos().map(\.versionId) == [elsewhere.versionId] + own + [next.versionId])
    }

    /*
     * A hundred files wait for their records. Fails if one more save takes the place of one of them, or if a file that has a
     * note already can't be saved again.
     */
    @Test func aFullListLosesNoFilesNote() async throws {
        let (server, vault, photo) = try await keeping()
        let others = (0 ..< OwedPhoto.files).map { OwedPhoto(workspaceId: server.workspace, nodeId: "file \($0)", versionId: "v", value: "sealed", at: Date()) }
        try await vault.change(owedPhotos: { _ in others })
        await vault.forgetSigners()
        let bytes = try Data(contentsOf: Self.photo) + Data([0]), before = photo.node.currentVersion?.id
        func save() async throws -> Opened {
            try await vault.uploadResult(bytes, name: photo.name, mime: "image/jpeg", in: server.b, replacing: photo, startedFrom: before, signing: (.own, .own))
        }
        await #expect(throws: Mirror.PhotosUnkept.self) { _ = try await save() }
        #expect(server.nodes[server.g]?.currentVersion?.id == before)
        #expect(await vault.owedPhotos() == others)

        try await vault.change(owedPhotos: { _ in others.dropLast() + [OwedPhoto(photo)] })
        let saved = try await save()
        #expect(await vault.owedPhotos().map(\.versionId) == others.dropLast().map(\.versionId) + [try #require(saved.node.currentVersion?.id)])
    }

    /*
     * A version landed without its record, and the next save is stopped as it is about to land. Fails if that one has wiped the
     * note of the first, whose record then never comes; or if the first one's note stays once another has landed.
     */
    @Test func aSaveThatIsStoppedLeavesTheNoteOfTheVersionBefore() async throws {
        let (server, vault, photo) = try await keeping()
        await vault.forgetSigners()
        func save(_ bytes: Data, over file: Opened, completing: @escaping @Sendable (String) throws -> Void = { _ in }) async throws -> Opened {
            try await vault.uploadResult(bytes, name: photo.name, mime: "image/jpeg", in: server.b, replacing: file, startedFrom: file.node.currentVersion?.id,
                                         signing: (.own, .own), onCompleting: completing)
        }
        let photoBytes = try Data(contentsOf: Self.photo), first = photoBytes + Data([0]), second = first + Data([0])
        let saved = try await save(first, over: photo)
        await #expect(throws: CancellationError.self) { _ = try await save(second, over: saved) { _ in throw CancellationError() } }
        #expect(await vault.owedPhotos().map(\.versionId) == [saved.node.currentVersion?.id], "a save that never lands is still noted")
        // And one the server refuses as it is about to land.
        server.intercept = { _, path, _ in path.last == "complete" ? (403, ["code": "forbidden", "message": "You can only view this."]) : nil }
        await #expect(throws: DriveAPIError.self) { _ = try await save(second, over: saved) }
        server.intercept = nil
        #expect(await vault.owedPhotos().map(\.versionId) == [saved.node.currentVersion?.id], "a save the server refused is still noted")
        let trusts = try server.ownerTrusts()
        await vault.adopt(signers: trusts)
        await vault.payOwedPhotos()
        #expect(try await said(server.g, server, vault)?.fingerprint == Self.hash(first))

        await vault.forgetSigners()
        let next = try await save(second, over: try #require(await vault.item(server.g)))
        let last = try await save(second + Data([0]), over: next)
        #expect(await vault.owedPhotos().filter { $0.versionId == next.node.currentVersion?.id }.isEmpty)
        #expect(await vault.owedPhotos().contains { $0.versionId == last.node.currentVersion?.id })
    }

    /* The version landed with its record, and only its note can't be dropped. Fails if that is said to have failed, or if the note stays for good. */
    @Test func aNoteThatCantBeDroppedFailsNothingThatLanded() async throws {
        let (server, vault, photo) = try await keeping()
        try await vault.refuseNotes(true, dropsOnly: true)
        let clean = Data("the place is gone".utf8)
        _ = try await vault.uploadResult(clean, name: photo.name, mime: "image/jpeg", in: server.b, replacing: photo,
                                         startedFrom: photo.node.currentVersion?.id, signing: (.own, .own))
        #expect(await vault.owedPhotos().count == 1)
        try await vault.refuseNotes(false)
        await vault.payOwedPhotos()
        #expect(await vault.owedPhotos().isEmpty)
        #expect(try await said(server.g, server, vault)?.fingerprint == Self.hash(clean))
    }

    /* A sync between the note and its version's landing finds the version before: the note is still there when it has landed. */
    @Test func aRecordOwedToAVersionStillOnItsWayOutlivesASync() async throws {
        let (server, vault, photo) = try await keeping()
        try await vault.owe(OwedPhoto(photo, version: "on its way"))
        await vault.later(OwedPhoto.landsWithin - 60)
        await vault.payOwedPhotos()
        #expect(await vault.owedPhotos().count == 1)
        await vault.later(OwedPhoto.landsWithin)
        await vault.payOwedPhotos()
        #expect(await vault.owedPhotos().isEmpty)
        #expect(server.nodes[server.g]?.metadataVersion == photo.node.metadataVersion)
    }

    /* Its file is gone, or in a family folder that isn't open here: kept for that, but not for good. */
    @Test func aRecordOwedToAFileThatNeverComesIsGivenUpInTheEnd() async throws {
        let (_, vault, _) = try await keeping()
        try await vault.owe(OwedPhoto(workspaceId: "elsewhere", nodeId: "gone", versionId: "v", value: "sealed", at: Date()))
        await vault.later(OwedPhoto.givenUp - 60)
        await vault.payOwedPhotos()
        #expect(await vault.owedPhotos().count == 1)
        await vault.later(OwedPhoto.givenUp)
        await vault.payOwedPhotos()
        #expect(await vault.owedPhotos().isEmpty)
    }

    /* In a folder shared with this person to edit, and since then only to look at: given up without asking. */
    @Test func aRecordThisPersonMayNoLongerWriteIsGivenUp() async throws {
        let (server, vault, photo) = try await keeping()
        let folder = try JSONSerialization.jsonObject(with: JSONEncoder().encode(try #require(server.nodes[server.b])))
        for role in ["editor", "viewer"] {
            try await vault.owe(OwedPhoto(photo))
            server.intercept = { method, path, _ in
                if path.last == "metadata" { return (403, ["code": "forbidden", "message": "You can only view this."]) }
                if path.last == "received" { return noSuchList }
                guard method == "GET", path.last == "shares" else { return nil }
                return (200, ["shares": [["id": "s", "workspaceId": server.workspace, "role": role, "keyEpoch": 1, "shareEnvelope": "", "createdAt": "", "node": folder,
                                          "granter": ["id": "sam", "name": "Sam", "email": "sam@example.org", "encryptionPublicKey": ""]] as [String: Any]]])
            }
            _ = try await vault.mountShares()
            await vault.payOwedPhotos()
            #expect(await vault.owedPhotos().count == (role == "editor" ? 1 : 0), "\(role)")
        }
    }

    /*
     * An extension is another process, which only the database keeps out. Fails if it can write while the app is changing the
     * list: what it noted in between would be lost.
     */
    @Test func noOtherProcessWritesWhileTheNotesChange() throws {
        let file = AppGroup.temporary.appendingPathComponent("mirror-\(UUID().uuidString).sqlite")
        let mirror = try #require(Mirror(url: file))
        var other: OpaquePointer?
        #expect(sqlite3_open_v2(file.path, &other, SQLITE_OPEN_READWRITE, nil) == SQLITE_OK)
        defer { sqlite3_close(other) }
        let write = "INSERT INTO documents (key, json) VALUES ('extension', 'x')"
        try mirror.changeDocument("photo-owed:me", gate: TemporaryCopies.copyGate(familyWorkspace: nil, account: CopyEpoch())) { _ in
            #expect(sqlite3_exec(other, write, nil, nil, nil) == SQLITE_BUSY)
            return Data("[]".utf8)
        }
        #expect(sqlite3_exec(other, write, nil, nil, nil) == SQLITE_OK)
        #expect(mirror.document("photo-owed:me") == Data("[]".utf8))
    }

    @Test func aRecordTheServerLeavesAloneIsNotTakenForTheOneSent() async throws {
        let server = try FakeDrive(attributed: true)
        let vault = try await ready(server)
        let g = try #require(await vault.item(server.g))
        // Someone else's file, whose name isn't this person's to replace.
        server.keepsNames = true
        let saved = try await vault.uploadResult(Data([1, 2]), name: g.name, mime: nil, in: server.b, replacing: g, startedFrom: g.node.currentVersion?.id, signing: (.own, .own))
        #expect(server.completedNames.count == 1 && server.nodes[server.g]?.metadataVersion == g.node.metadataVersion)
        #expect(saved.metadata == g.metadata && saved.node.metadataVersion == g.node.metadataVersion)
    }

    @Test func aFileWithoutAValueOrWithSomebodyElsesSaysNothingOfOnesOwn() async throws {
        let server = try FakeDrive(attributed: true)
        let vault = try await ready(server)
        // As an app before this one left it.
        let g = try #require(await vault.item(server.g))
        #expect(g.metadata.attributes[photoAttribute()] == nil)
        #expect(await vault.ownPhoto(of: g) == nil)
        // Written by another account, which may have made it say anything.
        let made = try await vault.upload(fileURL: Self.photo, name: "IMG_1.jpg", mime: "image/jpeg", in: server.a, replacing: nil)
        await vault.adopt(accountKey: try randomBytes(length: 32))
        #expect(await vault.ownPhoto(of: made) == nil)
        #expect(try await said(made.id, server, vault)?.place == Self.place)
    }
}
}

extension Vault {
    var mirrorFile: URL? { mirror.map { URL(fileURLWithPath: $0.path) } }
    /* The disk refuses the notes of what is owed, or only that the last one goes, as a full one does. */
    func refuseNotes(_ refused: Bool, dropsOnly: Bool = false) throws {
        let mirror = try #require(mirror)
        try #require(mirror.exec(refused
            ? "CREATE TRIGGER refuses BEFORE INSERT ON documents WHEN NEW.key GLOB 'photo-owed:*'\(dropsOnly ? " AND CAST(NEW.json AS TEXT) = '[]'" : "") BEGIN SELECT RAISE(FAIL, 'full'); END"
            : "DROP TRIGGER refuses"))
    }
    func judged(by judge: (any FamilyJudge)?) { familyJudge = judge }
    func later(_ seconds: TimeInterval) { photoNow = { Date().addingTimeInterval(seconds) } }
}

extension OwedPhoto {
    /* Owed to `version` of the file, as a save that is about to land notes it. */
    init(_ item: Opened, version: String? = nil) {
        self.init(workspaceId: item.node.workspaceId, nodeId: item.id, versionId: version ?? item.node.currentVersion!.id, value: "sealed", at: Date())
    }
}
