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
     * The extension fetches a thumbnail, the tags list and a page of the feed; the app signs out and wipes; the extension's
     * writes land after. Fails if any of them is kept, or if the next session's mirror is refused as well.
     */
    @Test func nothingIsWrittenAfterAnotherProcessWiped() throws {
        let files = try #require(Mirror(url: file))
        try files.putDocument("tags", Data([1]), gate: gate)
        try #require(Mirror(url: file)).wipe()
        #expect(throws: CancellationError.self) { try files.putDocument("tags", Data([1]), gate: gate) }
        #expect(throws: CancellationError.self) { try files.putThumbnail("v", of: "w", Data([1]), gate: gate, asked: files.letGoes(of: "w")) }
        #expect(files.commit("w", batch) == .failed)
        let next = try #require(Mirror(url: file))
        #expect(next.document("tags") == nil && next.thumbnail("v") == nil && next.state("w")?.cursor == 0)
        try next.putDocument("tags", Data([2]), gate: gate)
        #expect(next.document("tags") == Data([2]) && next.commit("w", batch) == .committed)
    }

    /* Fails if a thumbnail the extension asked for before the app let go of its family is kept after, or is the caller's to show. */
    @Test func aThumbnailOfAFamilyAnotherProcessLetGoOfIsntKept() throws {
        let files = try #require(Mirror(url: file))
        let asked = files.letGoes(of: "w")
        try #require(Mirror(url: file)).letGo(of: ["w"])
        #expect(throws: CancellationError.self) { try files.putThumbnail("v", of: "w", Data([1]), gate: gate, asked: asked) }
        #expect(files.thumbnail("v") == nil)
        try files.putThumbnail("v", of: "w", Data([1]), gate: gate, asked: files.letGoes(of: "w"))
        #expect(files.thumbnail("v") != nil)
    }

    /*
     * A vault whose session couldn't be read, or had gone, as its mirror was opened. Fails if it writes before the session is
     * known to stand (its wipe may be over, and the count already moved), or never writes again once it is.
     */
    @Test func aMirrorWritesOnlyOnceItsSessionIsKnownToStand() throws {
        nonisolated(unsafe) var stored = false
        let opened = Mirror(url: file, stands: { stored })
        let mirror = try #require(opened)
        try mirror.putDocument("tags", Data([1]), gate: gate)
        #expect(mirror.document("tags") == nil && mirror.commit("w", batch) == .failed)
        stored = true
        try mirror.putDocument("tags", Data([1]), gate: gate)
        #expect(mirror.document("tags") != nil)
    }

    /* A mirror from before the column, opened while another process writes for longer than it waits. Fails if this run then keeps no thumbnail. */
    @Test func theColumnALongWriteRefusedIsAddedLater() throws {
        _ = try #require(Mirror(url: file))
        var other: OpaquePointer?
        try #require(sqlite3_open(file.path, &other) == SQLITE_OK)
        defer { sqlite3_close(other) }
        try #require(sqlite3_exec(other, "ALTER TABLE thumbnails DROP COLUMN workspace_id", nil, nil, nil) == SQLITE_OK)
        try #require(sqlite3_exec(other, "BEGIN IMMEDIATE", nil, nil, nil) == SQLITE_OK)
        let mirror = try #require(Mirror(url: file))
        try #require(sqlite3_exec(other, "COMMIT", nil, nil, nil) == SQLITE_OK)
        try mirror.putThumbnail("v", of: "w", Data([1]), gate: gate, asked: mirror.letGoes(of: "w"))
        #expect(mirror.thumbnail("v") == Data([1]))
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
}
