import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * Photo details in Info: what the screen says of a photo the core read, the photo's own time never shifted to this phone's,
 * and Apple Maps opened only at the checked numbers. What the core says of each photo is its own test's (photo_info.rs
 * against info.json).
 */
@Suite struct PhotoDetailsTests {
    private static let info = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        .appendingPathComponent("../../../../../../../e2e/fixtures/images/info/info.json").standardizedFileURL

    private func info(taken: String? = nil, offset: String? = nil, width: UInt32? = 96, place: PhotoPlace = .none,
                      destination: PhotoPoint? = nil) -> PhotoInfo {
        PhotoInfo(taken: taken, takenOffset: offset, camera: nil, lens: nil, exposure: nil, width: width, height: 64, software: nil, author: nil,
                  copyright: nil, caption: nil, place: place, destination: destination, offMap: false)
    }

    @Test func thePhotosOwnTimeIsNeverShifted() {
        let zone = NSTimeZone.default
        defer { NSTimeZone.default = zone }
        NSTimeZone.default = TimeZone(identifier: "Asia/Tokyo")!
        let gb = Locale(identifier: "en_GB")
        #expect(PhotoDetails.rows(info(taken: "2026-11-30T16:20:05", offset: "+01:00"), locale: gb).first
            == .init(label: "Taken", value: "30 Nov 2026, 16:20 (UTC+01:00)"))
        #expect(PhotoDetails.rows(info(taken: "2026-11-30T23:59:59"), locale: gb).first?.value == "30 Nov 2026, 23:59")
        #expect(PhotoDetails.rows(info(taken: "soon"), locale: gb).map(\.label) == ["Dimensions"])
    }

    @Test func aPhotoThatSaysNothingSaysSo() {
        let bare = info()
        #expect(PhotoDetails.empty(bare, rows: PhotoDetails.rows(bare)) == PhotoDetails.noOther)
        let nothing = info(width: nil)
        #expect(PhotoDetails.empty(nothing, rows: PhotoDetails.rows(nothing)) == PhotoDetails.none)
        // A place it can't read is something said: never "No photo details".
        let unread = info(place: .unread)
        #expect(PhotoDetails.empty(unread, rows: PhotoDetails.rows(unread)) == nil)
        let going = info(destination: PhotoPoint(latitudeE6: 51_507_361, longitudeE6: -127_500))
        #expect(PhotoDetails.empty(going, rows: PhotoDetails.rows(going)) == nil)
    }

    @Test func itIsOfferedForTheKindsTheWebOffersItFor() throws {
        struct Table: Decodable {
            struct Kind: Decodable { let name: String; let mime: String?; let photo: Bool }
            let kinds: [Kind]
        }
        let kinds = try JSONDecoder().decode(Table.self, from: Data(contentsOf: Self.info)).kinds
        #expect(!kinds.isEmpty)
        for kind in kinds { #expect(PhotoDetails.offered(name: kind.name, mime: kind.mime) == kind.photo, "\(kind)") }
    }

    @Test func appleMapsOpensAtTheCheckedNumbers() {
        #expect(PhotoDetails.mapsAddress(latitudeE6: 51_507_361, longitudeE6: -127_500)?.absoluteString
            == "https://maps.apple.com/?ll=51.507361,-0.127500&q=51.507361,-0.127500")
        #expect(PhotoDetails.mapsAddress(latitudeE6: 90_000_001, longitudeE6: 0) == nil)
    }

    /* The core's own read, past the file's address: it stops where it next asks, instead of reading on for nobody. */
    @Test(.timeLimit(.minutes(10))) func aReadInTheCoreStopsWhenItIsLetGoOf() async throws {
        let control = RunControl(watchdogMillis: toolWatchdogMillis(), clock: nil)
        let began = AsyncStream<Void>.makeStream()
        let bare = info()
        let reading = Task {
            try await Vault.reading(control) {
                began.continuation.yield()
                // Five minutes unless it is let go of: a busy full run can be that slow to do so.
                for _ in 0..<60_000 {
                    try control.progress()
                    Thread.sleep(forTimeInterval: 0.005)
                }
                return bare
            }
        }
        for await _ in began.stream { break }
        reading.cancel()
        let answer = await reading.result
        #expect(throws: (any Error).self) { try answer.get() }
    }
}

extension OnFakeDrive {
    @Suite(.timeLimit(.minutes(10))) struct PhotoDetailsReadTests {
        /* Info closed or the session ended with the read on its way: it ends at once, with nothing. */
        @Test func aReadLetGoOfEndsWithNothing() async throws {
            let server = try FakeDrive()
            let vault = try await CompressWalkTests().readyVault(server)
            _ = try await vault.listChildren(of: server.a)
            let file = try await vault.resolve(server.f)
            let asked = AsyncStream<Void>.makeStream()
            let gate = DispatchSemaphore(value: 0)
            server.intercept = { @Sendable method, parts, _ in
                guard method == "GET", parts.last == "url" else { return nil }
                asked.continuation.yield()
                _ = gate.wait(timeout: .now() + 20)
                return (500, ["message": "too late"])
            }
            let hold = try await PhotoHold(file, vault: vault)
            let reading = Task { try await vault.photoInfo(of: file, under: hold) }
            for await _ in asked.stream { break }
            let began = ContinuousClock.now
            reading.cancel()
            let answer = await reading.result
            gate.signal()
            #expect(throws: (any Error).self) { try answer.get() }
            #expect(ContinuousClock.now - began < .seconds(10))
        }

        /*
         * A family's photo is its members' to see: read as its folder is let go of here, it is never shown, and one on screen
         * is told of it. Fails if a read outlives the membership it was asked under.
         */
        @Test func aFamilysPhotoGoesWithItsFolder() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let camera = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
                .appendingPathComponent("../../../../../../../e2e/fixtures/images/edit/details/camera.jpg").standardizedFileURL
            let id = try ThumbnailOfTests.photo(family, server, thumbnail: Data(repeating: 9, count: 400), bytes: Data(contentsOf: camera))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            let vault = phone.vault
            _ = try await vault.children(of: family.rootId)
            let row = try #require(await vault.item(id))
            let shown = try await PhotoHold(row, vault: vault)
            #expect(try await vault.photoInfo(of: row, under: shown).width == 192)
            try shown.stands()

            let heard = AsyncStream<Void>.makeStream()
            let listening = NotificationCenter.default.addObserver(forName: ArchiveSessions.familyClosed, object: nil, queue: nil) { note in
                if note.userInfo?["archive"] as? UUID == shown.identity { heard.continuation.yield() }
            }
            defer { NotificationCenter.default.removeObserver(listening) }
            let version = try #require(row.node.currentVersion?.id)
            server.lock.withLock { server.holds = { $0.url?.path.contains(version) == true } }
            let hold = try await PhotoHold(row, vault: vault)
            let reading = Task { try await vault.photoInfo(of: row, under: hold) }
            #expect(await server.arrived())
            _ = await vault.forgetWorkspaces([family.workspaceId])
            server.heldRelease.signal()
            let answer = await reading.result
            #expect(throws: FamilyFailure(message: FamilyWords.openAgain)) { try answer.get() }
            for await _ in heard.stream { break }
            #expect(throws: FamilyFailure(message: FamilyWords.openAgain)) { try shown.stands() }
        }

        /* Opened as a share's, its folder then proven a family's: what the share's key opened isn't shown. */
        @Test func aSharedPhotoGoesOnceItsFolderIsProvenAFamilys() async throws {
            let server = try FakeDrive()
            let vault = try await CompressWalkTests().readyVault(server)
            _ = try await vault.listChildren(of: server.a)
            let file = try await vault.resolve(server.f)
            let shown = try await PhotoHold(file, vault: vault)
            let hold = try await PhotoHold(file, vault: vault)
            try hold.stands()
            let heard = AsyncStream<Void>.makeStream()
            let listening = NotificationCenter.default.addObserver(forName: ArchiveSessions.familyClosed, object: nil, queue: nil) { note in
                if note.userInfo?["archive"] as? UUID == shown.identity { heard.continuation.yield() }
            }
            defer { NotificationCenter.default.removeObserver(listening) }
            let workspace = server.workspace
            server.intercept = { @Sendable method, parts, _ in
                guard method == "GET", parts.last == "url" else { return nil }
                ArchiveSessions.proveFamilies([workspace])
                return (500, ["message": "too late"])
            }
            await #expect(throws: FamilyFailure(message: FamilyWords.openAgain)) { try await vault.photoInfo(of: file, under: hold) }
            // One on screen since before is told, and no longer stands; a new one isn't given under the share.
            for await _ in heard.stream { break }
            #expect(throws: FamilyFailure(message: FamilyWords.openAgain)) { try shown.stands() }
            await #expect(throws: FamilyFailure(message: FamilyWords.openAgain)) { try await PhotoHold(file, vault: vault) }
        }
    }
}
