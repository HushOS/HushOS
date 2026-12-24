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
        var text = "a photo"
        let era = "library-1"
        let source = "the phone"
        let exact = true
        func whole() -> Bool { true }
        func mark(of photo: PhotoRef) -> String? { "7" }
        func read(_ photo: PhotoRef, into take: @escaping @Sendable (Data) throws -> Void) async throws { try take(Data(text.utf8)) }
        func file(of photo: PhotoRef) -> PhotoFile? { nil }
    }

    private final class Here: @unchecked Sendable {
        let family: FamilyFixture
        let server: FamilyServer
        var phone: FamilyFixture.Phone
        let other: FamilyFixture.Phone
        let key: Data
        var clock = Date(timeIntervalSince1970: 1_800_000_000)
        /* The server refuses the question about copies. */
        var refuses = false
        /* What it says of each. */
        var state = "there"
        /* What this phone's photo is. */
        var text = "a photo"
        private let file = AppGroup.temporary.appendingPathComponent("mirror-\(UUID().uuidString).sqlite")

        init() async throws {
            (family, key) = (try FamilyFixture(), try randomBytes(length: 32))
            server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            (phone, other) = (try await family.phone(server), try await family.phone(server))
            for phone in [phone, other] {
                guard case .accepted = await phone.sync.sync(family.summary) else { throw FamilyFailure(message: "not accepted") }
            }
            await phone.vault.useMirror(try #require(Mirror(url: file)), page: 100)
            server.rotations.feedBySequence = true
            server.keptRoute = { [unowned self] _, rest, sent, _ in
                guard rest.suffix(2) == ["copies", "check"] else { return nil }
                if refuses { return (404, ["code": "not-found", "message": "No."]) }
                return (200, ["results": (sent["items"] as? [[String: String]] ?? []).map { ["id": $0["id"]!, "state": state, "placed": true] as [String: Any] }])
            }
        }

        func finder() async throws -> PhotoFinder {
            try await PhotoFinder(phone.vault, Phone(text: text), PhotoTarget(space: family.workspaceId, folder: family.rootId, open: true), key: key, families: phone.sync, mayRead: { true }, again: { $0 < 3 }) { [self] in clock }
        }
        func look(_ photo: PhotoRef = PhotoFamilyTests.one) async throws -> PhotoFound { try #require(try await finder().find([photo]).first) }
        /* The Files extension hears the family refused: its rows stay, and nothing of it is answered before the next check. */
        func refusedElsewhere() throws { try #require(Mirror(url: file)).letGo(of: [family.workspaceId.lowercased()], rows: false) }
        func change(_ id: String, _ edit: (inout [String: Any]) -> Void = { _ in }) { server.lock.withLock { server.change(id, edit) } }
        func month() async throws -> Int { clock += 31 * 24 * 60 * 60; return try await finder().recheck() }
        /* The app as its next launch finds this phone: what is on disk, the family let go of. */
        func launchWithoutTheFamily() async throws {
            phone = try await family.phone(server)
            await phone.vault.useMirror(try #require(Mirror(url: file)), page: 100)
        }
        /* Her other phone puts the photo into the family's folder. */
        @discardableResult
        func sendFromOther(in folder: String? = nil) async throws -> String {
            let url = AppGroup.temporary.appendingPathComponent(UUID().uuidString)
            try Data("a photo".utf8).write(to: url)
            defer { try? FileManager.default.removeItem(at: url) }
            return try await other.vault.upload(fileURL: url, name: "IMG_1.jpg", mime: "image/jpeg", in: folder ?? family.rootId, replacing: nil).id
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

    /* A photo of hers is edited, and somebody else in the family has files in the folder. Fails if the edit could get the name of one of theirs. */
    @Test func anothersFileHoldsItsName() async throws {
        let here = try await Here()
        defer { here.phone.done() }
        try await here.sendFromOther()
        #expect(try await here.look() == .settled(Self.one))
        let theirs = try await here.sendFromOther()
        here.change(theirs) { row in
            var version = row["currentVersion"] as! [String: Any]
            version["signer"] = ["id": here.family.creator.userId]
            row["currentVersion"] = version
        }
        here.text = "an edit"
        let finder = try await here.finder()
        guard case .goes(let edit) = try await finder.find([Self.one], compareAll: true).first else { Issue.record("it goes up"); return }
        #expect(edit.step == .edited)
        #expect(await finder.names.filter { $0 == "IMG_1.jpg" }.count == 2)
    }

    /*
     * A file of hers in the folder that doesn't open here, or lies in a folder this phone never heard of, may be the photo. Fails if
     * it goes up a second time, or if everything else waits with it.
     */
    @Test func aFileThatDoesNotOpenMayBeThePhoto() async throws {
        let here = try await Here()
        defer { here.phone.done() }
        let id = try await here.sendFromOther()
        let name = try #require(here.server.node(id)).metadataEnvelope
        func change(_ edit: (inout [String: Any]) -> Void) { here.change(id, edit) }
        change { $0["metadataEnvelope"] = base64urlEncode(bytes: Data(repeating: 1, count: 312)) }
        #expect(try await here.look() == .mayBeThere(Self.one))
        here.text = String(repeating: "another length", count: 1000)
        guard case .goes = try await here.look() else { Issue.record("it can't be that one"); return }
        here.text = "a photo"
        change { row in
            var version = row["currentVersion"] as! [String: Any]
            version["signer"] = ["id": here.family.creator.userId]
            row["currentVersion"] = version
        }
        guard case .goes = try await here.look() else { Issue.record("somebody else's is theirs"); return }
        change { row in
            var version = row["currentVersion"] as! [String: Any]
            version["signer"] = ["id": here.family.member.userId]
            (row["currentVersion"], row["metadataEnvelope"]) = (version, name)
        }
        #expect(try await here.look() == .settled(Self.one))
        // It was open here, and what it is now isn't.
        change { $0["metadataEnvelope"] = base64urlEncode(bytes: Data(repeating: 1, count: 312)) }
        let two = PhotoRef(id: "2")
        #expect(try await here.look(two) == .mayBeThere(two))
    }

    /*
     * The Files extension heard the family refused, and this process checked it before that. Fails if the folder, let go of here,
     * is taken for an empty one.
     */
    @Test func aFolderThatWasLetGoOfIsNotEmpty() async throws {
        let here = try await Here()
        defer { here.phone.done() }
        try await here.sendFromOther()
        _ = try await here.phone.vault.pullArea(here.family.workspaceId.lowercased())
        try here.refusedElsewhere()
        #expect(try await here.look() == .waits(Self.one))
        guard case .accepted = await here.phone.sync.sync(here.family.summary) else { Issue.record("the family wasn't accepted"); return }
        #expect(try await here.look() == .settled(Self.one))
    }

    /*
     * Its stored file is lost, and the folder it is in changed since and doesn't open here: it may have been moved out. Fails if
     * where the folder was before decides that the photo goes up again.
     */
    @Test func aLostFileInAFolderThatDoesNotOpenIsNotJudged() async throws {
        let here = try await Here()
        defer { here.phone.done() }
        let folder = try await here.other.vault.createFolder(in: here.family.rootId, name: "2026").id
        try await here.sendFromOther(in: folder)
        #expect(try await here.look() == .settled(Self.one))
        let name = try #require(here.server.node(folder)).metadataEnvelope
        here.change(folder) { $0["metadataEnvelope"] = base64urlEncode(bytes: Data(repeating: 1, count: 312)) }
        here.state = "missing"
        #expect(try await here.month() == 0)
        #expect(try await here.finder().lost() == [:])
        here.change(folder) { $0["metadataEnvelope"] = name }
        #expect(try await here.month() == 1)
        guard case .goes = try await here.look() else { Issue.record("it is in the folder, and lost"); return }
    }

    /*
     * The feed never named the folder her photo is in, read from its beginning too: such a row isn't even handed out to be
     * opened. Fails if the photo goes up once more, for nothing in the index speaks of it.
     */
    @Test func aPhotoInAFolderNobodyToldOfMayBeThere() async throws {
        let here = try await Here()
        defer { here.phone.done() }
        let folder = try await here.other.vault.createFolder(in: here.family.rootId, name: "2026").id
        here.server.rotations.unlisted = [folder]
        try await here.sendFromOther(in: folder)
        #expect(try await here.look() == .mayBeThere(Self.one))
        here.server.rotations.unlisted = []
        here.change(folder)
        #expect(try await here.look() == .settled(Self.one))
    }

    /*
     * The rows of the folder stay on this phone, and her photo was deleted for good since. Fails if the next launch goes by what
     * was kept: before the family was checked, before the feed was read to its end, or after.
     */
    @Test func whatThisPhoneKeptIsNoAnswer() async throws {
        let here = try await Here()
        defer { here.phone.done() }
        let id = try await here.sendFromOther()
        #expect(try await here.look() == .settled(Self.one))
        here.server.lock.withLock {
            here.server.rotations.seq += 1
            here.server.tree[id] = nil
            here.server.rotations.tombstones = [(id, here.server.rotations.seq)]
        }
        try await here.launchWithoutTheFamily()
        let two = PhotoRef(id: "2")
        here.server.groupsFail = true
        #expect(try await here.look(two) == .waits(two), "the family isn't checked")
        here.server.groupsFail = false
        here.server.rotations.feedFails = true
        #expect(try await here.look(two) == .waits(two), "the feed isn't read")
        here.server.rotations.feedFails = false
        guard case .goes = try await here.look(two) else { Issue.record("it isn't there any more"); return }
    }

    /*
     * She left on another day, and this phone let go of the family then: it starts with no word of it. Fails if the photos that were
     * there go on as backed up for good.
     */
    @Test func aFamilyThatWasLeftBeforeTheAppStartedClosesItsFolderToo() async throws {
        let here = try await Here()
        defer { here.phone.done() }
        try await here.sendFromOther()
        #expect(try await here.look() == .settled(Self.one))
        here.refuses = true
        (here.server.listed, here.server.notMember) = (false, true)
        try await here.launchWithoutTheFamily()
        #expect(await here.phone.sync.familyAreas().isEmpty)
        #expect(try await here.month() == 1)
        #expect(try await here.finder().lost() == [.lostThere: 1])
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
