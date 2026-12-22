import CryptoKit
import Foundation
import HushOSCore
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

        // A session's later save brings none.
        let current = try #require(after.currentVersion?.id)
        _ = try await vault.uploadResult(Data("later".utf8), name: photo.name, mime: "image/jpeg", in: server.b, replacing: saved, startedFrom: current,
                                         signing: (.own, .own), editSession: EditSessionSave(id: "session-1", amends: current))
        #expect(server.completedNames.count == 1 && server.nodes[server.g]?.metadataVersion == after.metadataVersion)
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
