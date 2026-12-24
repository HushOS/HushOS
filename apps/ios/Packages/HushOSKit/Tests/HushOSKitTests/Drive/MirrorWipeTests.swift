import Foundation
import HushOSClient
import SQLite3
import Testing
@testable import HushOSKit

/* The mirror between processes: each opens the one file for itself, so two mirrors here are the app and the Files extension. */
@Suite final class MirrorWipeTests {
    let file = FileManager.default.temporaryDirectory.appendingPathComponent("mirror-wipe-\(UUID().uuidString)/mirror.sqlite")
    let gate = TemporaryCopies.copyGate(familyWorkspace: nil, account: CopyEpoch())
    deinit { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }

    var batch: MirrorBatch {
        let start = MirrorState(generation: 0, cursor: 0, whole: false, fillingFrom: nil)
        return MirrorBatch(expect: start, clear: false, puts: [], deletes: [], next: MirrorState(generation: 0, cursor: 5, whole: true, fillingFrom: nil))
    }

    /*
     * The extension fetches the tags list and a page of the feed; the app signs out and wipes; the extension's
     * writes land after. Fails if any of them is kept, or if the next session's mirror is refused as well.
     */
    @Test func nothingIsWrittenAfterAnotherProcessWiped() throws {
        let files = try #require(Mirror(url: file))
        try files.putDocument("tags", Data([1]), gate: gate)
        try #require(Mirror(url: file)).wipe()
        #expect(throws: CancellationError.self) { try files.putDocument("tags", Data([1]), gate: gate) }
        #expect(files.commit("w", batch) == .failed)
        let next = try #require(Mirror(url: file))
        #expect(next.document("tags") == nil && next.state("w")?.cursor == 0)
        try next.putDocument("tags", Data([2]), gate: gate)
        #expect(next.document("tags") == Data([2]) && next.commit("w", batch) == .committed)
    }

    /*
     * A vault whose session couldn't be read, or had gone, as its mirror was opened. Fails if it writes before the session is
     * known to stand (its wipe may be over, and the count already moved), or never writes again once it is.
     */
    @Test func aMirrorWritesOnlyOnceItsSessionIsKnownToStand() throws {
        nonisolated(unsafe) var stored = false
        let opened = Mirror(url: file, stands: { stored })
        let mirror = try #require(opened)
        #expect(throws: Mirror.PhotosUnkept.self) { try mirror.putDocument("tags", Data([1]), gate: gate) }
        #expect(mirror.document("tags") == nil && mirror.commit("w", batch) == .failed)
        stored = true
        try mirror.putDocument("tags", Data([1]), gate: gate)
        #expect(mirror.document("tags") != nil)
    }

    /*
     * The session read just before a sign-out, the vault made just after it: none is made of the ended session. Fails if one
     * is, with the epoch from after the sign-out, under which whatever it was asked for is kept.
     */
    @Test func aSessionReadBeforeASignOutOpensNoVaultAfterIt() {
        let account = CopyEpoch()
        var reads = 0
        let vault = Vault.Current().vault(stored: {
            reads += 1
            guard reads == 1 else { return nil }
            TemporaryCopies.endAccount(account)
            return SharedKeychain.Session(origin: "https://hush.example", token: "old", userId: UUID().uuidString)
        }, account: account)
        #expect(vault == nil)
    }

    /* A mirror as the version before `ThumbnailStore` left it, with some 6 MB of small pictures in it. */
    private func withOldPictures() throws -> Mirror {
        let mirror = try #require(Mirror(url: file))
        try mirror.putDocument("tags", Data([1]), gate: gate)
        #expect(mirror.exec("CREATE TABLE thumbnails (version_id TEXT PRIMARY KEY, bytes BLOB NOT NULL)"))
        #expect(mirror.exec("""
            WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 450)
            INSERT INTO thumbnails SELECT 'v' || i, CAST('sealed-picture' || hex(randomblob(7000)) AS BLOB) FROM n
            """))
        mirror.exec("PRAGMA wal_checkpoint(TRUNCATE)")
        return mirror
    }

    /* Those left; nil once the table is gone. */
    private func oldPictures(_ mirror: Mirror) -> Int? { mirror.checkedQuery("SELECT count(*) FROM thumbnails") { Int(sqlite3_column_int64($0, 0)) }?.first }

    /*
     * The old small pictures go behind the first screen and not as a mirror opens, which the Files extension does in seconds
     * the system gave it. Fails if opening takes them, if they stay, if anything else goes, or if a
     * mirror open meanwhile no longer writes.
     */
    @Test func theOldSmallPicturesGoBehindTheFirstScreen() async throws {
        let mirror = try withOldPictures()
        #expect(oldPictures(try #require(Mirror(url: file))) == 450)
        await Mirror.dropOldPictures(at: file)
        #expect(oldPictures(mirror) == nil)
        #expect(mirror.document("tags") == Data([1]) && mirror.commit("w", batch) == .committed)
    }

    /* Another process holds the file, then lets go of it. Fails if what was left then is never taken up again. */
    @Test func theOldSmallPicturesCutShortGoTheNextTime() async throws {
        let mirror = try withOldPictures()
        #expect(mirror.exec("BEGIN IMMEDIATE"))
        await Mirror.dropOldPictures(at: file)
        #expect(mirror.exec("COMMIT") && oldPictures(mirror) == 450)
        await Mirror.dropOldPictures(at: file)
        #expect(oldPictures(mirror) == nil)
    }

    /*
     * A family's end before they went: nothing says which are its. Fails if they stay, or if they are said to be gone while the
     * file was another process's.
     */
    @Test func aFamilysEndTakesTheOldSmallPictures() throws {
        let mirror = try withOldPictures(), other = try #require(Mirror(url: file))
        #expect(other.exec("BEGIN IMMEDIATE"))
        #expect(!mirror.letGo(of: ["w"]))
        #expect(other.exec("COMMIT") && oldPictures(mirror) == 450)
        #expect(mirror.letGo(of: ["w"]) && oldPictures(mirror) == nil)
    }

    /* A sign-out before they went. Fails if the account's sealed pictures stay on the phone, in the file's free room too. */
    @Test func aSignOutTakesTheOldSmallPictures() throws {
        let mirror = try withOldPictures()
        #expect(try Data(contentsOf: file).range(of: Data("sealed-picture".utf8)) != nil)
        #expect(try #require(Mirror(url: file)).wipe())
        #expect(oldPictures(mirror) == nil)
        #expect(try Data(contentsOf: file).range(of: Data("sealed-picture".utf8)) == nil)
    }
}
