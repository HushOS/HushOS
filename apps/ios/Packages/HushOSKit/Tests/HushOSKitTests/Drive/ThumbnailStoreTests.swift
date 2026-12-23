import Foundation
import SQLite3
import Testing
@testable import HushOSKit

/* The small pictures' own file (ThumbnailStore). Two stores on one file are the app and the Files extension. */
@Suite final class ThumbnailStoreTests {
    let mirror = FileManager.default.temporaryDirectory.appendingPathComponent("pictures-\(UUID().uuidString)/mirror.sqlite")
    let gate = TemporaryCopies.copyGate(familyWorkspace: nil, account: CopyEpoch())
    var file: URL { ThumbnailStore.file(beside: mirror) }
    init() throws { try FileManager.default.createDirectory(at: mirror.deletingLastPathComponent(), withIntermediateDirectories: true) }
    deinit { try? FileManager.default.removeItem(at: mirror.deletingLastPathComponent()) }

    private func open(limit: Int = ThumbnailStore.limit) throws -> ThumbnailStore { try #require(ThumbnailStore(url: file, limit: limit)) }
    private func keep(_ version: String, of workspace: String = "w", bytes: Int = 1, in store: ThumbnailStore) throws {
        try store.keep(version, of: workspace, Data(repeating: 7, count: bytes), gate: gate, asked: store.letGoes)
    }

    /* Another process in the middle of a write, for as long as `body` runs. */
    private func whileAnotherWrites(_ body: () throws -> Void) throws {
        var other: OpaquePointer?
        try #require(sqlite3_open(file.path, &other) == SQLITE_OK)
        defer { sqlite3_close(other) }
        try #require(sqlite3_exec(other, "BEGIN IMMEDIATE", nil, nil, nil) == SQLITE_OK)
        defer { sqlite3_exec(other, "COMMIT", nil, nil, nil) }
        try body()
    }

    /*
     * Past the limit, those not seen for longest go, and one drawn since stays however long ago it was fetched. Fails if the
     * file goes on growing, if everything goes, or if they go by when they were fetched.
     */
    @Test func pastTheLimitThoseNotSeenForLongestGo() throws {
        let store = try open(limit: 2_000_000)
        for n in 0 ..< 120 { try keep("v\(n)", bytes: 8_000, in: store) }
        #expect(store.sealed("v0") != nil && store.sealed("v1") != nil)
        for n in 120 ..< 400 {
            try keep("v\(n)", bytes: 8_000, in: store)
            if n % 50 == 0 { #expect(store.sealed("v0") != nil) }
        }
        let left = (0 ..< 400).filter { store.sealed("v\($0)") != nil }
        #expect(left.contains(0), "seen all along")
        #expect(!left.contains(2) && !left.contains(1), "not seen for longest")
        #expect(Set(300 ..< 400).isSubset(of: left), "the last ones fetched")
        #expect((150 ... 250).contains(left.count), "\(left.count) of 8,000 bytes in 2,000,000")
        // What is said of a picture goes with it, or the limit counts what isn't there.
        #expect(try pictures() == left.count)
    }

    private func pictures() throws -> Int {
        var db: OpaquePointer?
        try #require(sqlite3_open(file.path, &db) == SQLITE_OK)
        defer { sqlite3_close(db) }
        var statement: OpaquePointer?
        try #require(sqlite3_prepare_v2(db, "SELECT (SELECT count(*) FROM kept), (SELECT count(*) FROM sealed)", -1, &statement, nil) == SQLITE_OK)
        defer { sqlite3_finalize(statement) }
        try #require(sqlite3_step(statement) == SQLITE_ROW)
        #expect(sqlite3_column_int(statement, 0) == sqlite3_column_int(statement, 1))
        return Int(sqlite3_column_int(statement, 0))
    }

    /* The extension fetches a picture while the app signs out. Fails if it is kept after, or the next session's is refused as well. */
    @Test func nothingIsKeptAfterAnotherProcessWiped() throws {
        let files = try open()
        try keep("v", in: files)
        #expect(try #require(Mirror(url: mirror)).wipe())
        #expect(files.sealed("v") == nil)
        #expect(throws: CancellationError.self) { try keep("v", in: files) }
        let next = try open()
        try keep("v", in: next)
        #expect(next.sealed("v") != nil)
    }

    /* Fails if a sign-out is taken for done while the pictures are still on the phone: it is owed, and done at the next try. */
    @Test func aSignOutThatCouldntEmptyThePicturesIsOwed() throws {
        try keep("v", in: try open())
        let account = try #require(Mirror(url: mirror))
        try whileAnotherWrites { #expect(!account.wipe()) }
        #expect(try open().sealed("v") != nil)
        #expect(account.wipe())
        #expect(try open().sealed("v") == nil)
    }

    /* Fails if a picture the extension asked for before the app let go of its family is kept after. */
    @Test func aPictureOfAFamilyAnotherProcessLetGoOfIsntKept() throws {
        let files = try open()
        let asked = files.letGoes
        try open().letGo(of: ["W"])
        try files.keep("v", of: "w", Data([1]), gate: gate, asked: asked)
        #expect(files.sealed("v") == nil)
        try keep("v", in: files)
        #expect(files.sealed("v") != nil)
    }

    /*
     * A family goes while another process writes for longer than this one waits. Fails if its pictures then stay for good, or
     * if another drive's go with them, or if the let-go says they are gone.
     */
    @Test func aFamilyLetGoOfWhileTheFileWasBusyGoesAtTheNextWrite() throws {
        let account = try #require(Mirror(url: mirror))
        let store = try #require(account.thumbnails)
        try keep("theirs", of: "family", in: store)
        try keep("mine", of: "own", in: store)
        try whileAnotherWrites { #expect(!account.letGo(of: ["family"])) }
        #expect(store.sealed("theirs") != nil)
        // Asked for before the family's went, so it isn't kept itself; the next one is.
        try keep("before", of: "own", in: store)
        #expect(store.sealed("theirs") == nil && store.sealed("mine") != nil && store.sealed("before") == nil)
        try keep("after", of: "own", in: store)
        #expect(store.sealed("after") != nil)
    }

    /* Fails if a file that is no database keeps every picture away from now on, or a sign-out from ending. */
    @Test func aFileThatIsNoDatabaseIsBegunAgain() throws {
        try Data(repeating: 65, count: 8_192).write(to: file)
        #expect(try open().wipe(), "a sign-out waits for a file nobody can read")
        try Data(repeating: 65, count: 8_192).write(to: file)
        let store = try #require(Mirror(url: mirror)?.thumbnails)
        try keep("v", in: store)
        #expect(store.sealed("v") != nil)
    }

    /* Fails if a file that is only busy as it is opened is taken for a broken one, or keeps nothing for the rest of the run. */
    @Test func aFileThatIsOnlyBusyIsLeftAsItIs() throws {
        try keep("v", in: try open())
        var late: ThumbnailStore?
        try whileAnotherWrites { late = try #require(Mirror(url: mirror)?.thumbnails) }
        let store = try #require(late)
        #expect(store.sealed("v") != nil)
        try keep("w", in: store)
        #expect(store.sealed("w") != nil)
    }

    /* The same for one made while another process had the empty file: its tables are made later. */
    @Test func theTablesALongWriteRefusedAreMadeLater() throws {
        var late: ThumbnailStore?
        try whileAnotherWrites { late = try open() }
        let store = try #require(late)
        try keep("v", in: store)
        #expect(store.sealed("v") != nil)
    }

    /* A screen of rows asks at once. Fails if each is a request of its own, more than the server takes go in one, or a row gets another's. */
    @Test func aScreensAddressesAreAskedForTogether() async throws {
        let asked = Asked()
        let addresses = ThumbnailAddresses { workspace, versions in
            asked.lock.withLock { asked.batches.append(versions.count) }
            if workspace == "refused" { throw CocoaError(.fileNoSuchFile) }
            return ThumbnailUrls(urls: versions.filter { $0 != "v7" }.map { .init(versionId: $0, url: "at-\($0)") })
        }
        let refused = Task { try await addresses.address(of: "v1", in: "refused") }
        let got = try await withThrowingTaskGroup(of: (Int, String?).self) { group in
            for n in 0 ..< 230 { group.addTask { (n, try await addresses.address(of: "v\(n)", in: "own")) } }
            return try await group.reduce(into: [Int: String?]()) { $0[$1.0] = $1.1 }
        }
        for n in 0 ..< 230 { #expect(got[n] == (n == 7 ? .some(nil) : "at-v\(n)")) }
        await #expect(throws: CocoaError.self) { _ = try await refused.value }
        #expect(asked.lock.withLock { asked.batches.max() ?? 0 } <= 100)
        #expect(asked.lock.withLock { asked.batches.count } <= 6, "\(asked.batches)")
    }
    /* Fails if what is held grows with the list, if a row on screen loses its picture, or if they go one at every row. */
    @Test func whatAListHoldsHasALimit() {
        var asked = LastAsked<Int>(limit: 100)
        var held: Set<Int> = []
        var cuts = 0
        for n in 0 ..< 1_000 {
            asked.ask(n)
            asked.ask(3)
            held.insert(n)
            let gone = asked.over(shown: [7, n])
            cuts += gone.isEmpty ? 0 : 1
            held.subtract(gone)
            #expect(held.count <= 101 && held.contains(n))
        }
        #expect(held.isSuperset(of: [3, 7, 950, 999]) && !held.contains(800) && cuts < 50)
        held.subtract(asked.all(but: [7, 999]))
        #expect(held == [7, 999])
    }

    private final class Asked: @unchecked Sendable {
        let lock = NSLock()
        var batches: [Int] = []
    }
}
