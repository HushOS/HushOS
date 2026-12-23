import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * PhotoFinder in a family's folder, which has a feed of its own and can be closed to the person: the real Vault and the family's
 * sync against FamilyServer. The rest is in PhotoFinderTests; Android's twin is PhotoFamilyTest.kt.
 */
extension OnFakeDrive {
@Suite struct PhotoFamilyTests {
    private struct Phone: PhotoLibrary {
        let era = "library-1"
        let exact = true
        func whole() -> Bool { true }
        func mark(of photo: PhotoRef) -> String? { "7" }
        func read(_ photo: PhotoRef, into take: @escaping @Sendable (Data) throws -> Void) async throws { try take(Data("a photo".utf8)) }
    }

    private final class Here: @unchecked Sendable {
        let family: FamilyFixture
        let server: FamilyServer
        let phone: FamilyFixture.Phone
        let other: FamilyFixture.Phone
        let key: Data
        var clock = Date(timeIntervalSince1970: 1_800_000_000)
        /* The server refuses the question about copies. */
        var refuses = false

        init() async throws {
            (family, key) = (try FamilyFixture(), try randomBytes(length: 32))
            server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            (phone, other) = (try await family.phone(server), try await family.phone(server))
            for phone in [phone, other] {
                guard case .accepted = await phone.sync.sync(family.summary) else { throw FamilyFailure(message: "not accepted") }
            }
            await phone.vault.useMirror(try #require(Mirror(url: AppGroup.temporary.appendingPathComponent("mirror-\(UUID().uuidString).sqlite"))), page: 100)
            server.keptRoute = { [unowned self] _, rest, sent, _ in
                guard rest.suffix(2) == ["copies", "check"] else { return nil }
                if refuses { return (404, ["code": "not-found", "message": "No."]) }
                return (200, ["results": (sent["items"] as? [[String: String]] ?? []).map { ["id": $0["id"]!, "state": "there", "placed": true] as [String: Any] }])
            }
        }

        func finder() async throws -> PhotoFinder {
            try await PhotoFinder(phone.vault, Phone(), PhotoTarget(space: family.workspaceId, folder: family.rootId, open: true), key: key, families: phone.sync) { [self] in clock }
        }
        func look() async throws -> PhotoFound { try #require(try await finder().find([PhotoFamilyTests.one]).first) }
        func month() async throws -> Int { clock += 31 * 24 * 60 * 60; return try await finder().recheck() }
        /* Her other phone puts the photo into the family's folder. */
        func sendFromOther() async throws {
            let url = AppGroup.temporary.appendingPathComponent(UUID().uuidString)
            try Data("a photo".utf8).write(to: url)
            defer { try? FileManager.default.removeItem(at: url) }
            _ = try await other.vault.upload(fileURL: url, name: "IMG_1.jpg", mime: "image/jpeg", in: family.rootId, replacing: nil)
        }
    }
    private static let one = PhotoRef(id: "1")

    /* Fails if this phone sends it once more, for it knew the folder from before. */
    @Test func whatAnotherDeviceJustPutThereIsFound() async throws {
        let here = try await Here()
        defer { here.phone.done() }
        var found = try await here.look()
        guard case .goes = found else { Issue.record("nothing is there yet"); return }
        try await here.sendFromOther()
        here.server.rotations.feedFails = true
        #expect(try await here.look() == .waits(Self.one), "nobody knows what is there")
        here.server.rotations.feedFails = false
        found = try await here.look()
        #expect(found == .settled(Self.one))
    }

    /*
     * The folder was deleted in the family, or the person isn't in it any more: her photos there are lost, and that is said. Fails
     * if this phone goes by the folders it knew at its start, or takes a family that a list left out for one that is closed.
     */
    @Test(arguments: [false, true]) func aFolderThatIsClosedIsReadFromTheFamilyAsItIsNow(left: Bool) async throws {
        let here = try await Here()
        defer { here.phone.done() }
        try await here.sendFromOther()
        let found = try await here.look()
        #expect(found == .settled(Self.one))
        here.refuses = true
        // The folder is there; only the question was refused.
        await #expect(throws: PhotoPlaceClosed.self) { try await here.month() }
        here.server.groupsFail = true
        #expect(try await here.month() == 0, "no answer")
        here.server.groupsFail = false
        here.server.listed = false
        #expect(try await here.month() == 0, "a list that leaves it out")
        #expect(try await here.finder().lost() == [:])
        if left { here.server.notMember = true } else { (here.server.listed, here.server.areaListed) = (true, false) }
        #expect(try await here.month() == 1)
        #expect(try await here.finder().lost() == [.lostThere: 1])
    }
}
}
