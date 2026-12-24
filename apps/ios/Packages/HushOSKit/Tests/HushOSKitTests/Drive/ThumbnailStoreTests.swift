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
     * A family goes while another process writes for longer than this one waits. Fails if the let-go says its pictures are gone,
     * if they aren't once it is tried again, or if another drive's go with them.
     */
    @Test func aFamilyLetGoOfWhileTheFileWasBusyIsOwed() throws {
        let account = try #require(Mirror(url: mirror))
        let store = try #require(account.thumbnails)
        try keep("theirs", of: "family", in: store)
        try keep("mine", of: "own", in: store)
        try whileAnotherWrites { #expect(!account.letGo(of: ["family"])) }
        #expect(store.sealed("theirs") != nil)
        #expect(account.letGo(of: ["family"]))
        #expect(store.sealed("theirs") == nil && store.sealed("mine") != nil)
    }

    /*
     * The drive is refused while another process writes to the pictures. Fails if the copy is said to be gone, if its rows go
     * before them (nothing would say whose the pictures left are), or if it doesn't go once it is tried again.
     */
    @Test func aRefusedDriveWhosePicturesDidntGoIsOwedWhole() throws {
        let account = try #require(Mirror(url: mirror))
        let store = try #require(account.thumbnails)
        try keep("own", of: "own", in: store)
        try account.putDocument("workspace:me", Data(#"{"workspaceId":"own"}"#.utf8), gate: gate)
        let refusals = account.driveRefusals
        try whileAnotherWrites { #expect(!account.forgetDrive(nil, document: "workspace:me")) }
        #expect(store.sealed("own") != nil)
        #expect(account.document("workspace:me") != nil && account.driveRefusals == refusals)
        #expect(account.forgetDrive(nil, document: "workspace:me"))
        #expect(store.sealed("own") == nil && account.document("workspace:me") == nil)
    }

    /* The extension finds a picture damaged as the app signs out and the next account in. Fails if the next account's goes. */
    @Test func aSessionThatEndedTakesNoPictureAway() throws {
        let files = try open()
        #expect(try #require(Mirror(url: mirror)).wipe())
        let next = try open()
        try keep("v", in: next)
        files.forget("v")
        #expect(next.sealed("v") != nil)
    }

    /* Its file can't be opened, then can. Fails if a family's end then never ends, or if no picture is kept for the rest of the run. */
    @Test func aStoreThatDidntOpenIsOpenedAgain() throws {
        try FileManager.default.createDirectory(at: file, withIntermediateDirectories: false)
        let account = try #require(Mirror(url: mirror))
        #expect(account.thumbnails == nil && !account.letGo(of: ["family"]))
        try FileManager.default.removeItem(at: file)
        #expect(account.letGo(of: ["family"]))
        try keep("v", in: try #require(account.thumbnails))
        #expect(account.thumbnails?.sealed("v") != nil)
    }

    /* Damage nobody saw as the file was opened. Fails if it keeps every picture away from then on, or a family's end from ending. */
    @Test func aFileFoundDamagedInUseIsBegunAgain() throws {
        let account = try #require(Mirror(url: mirror))
        for n in 0 ..< 20 { try keep("v\(n)", bytes: 8_000, in: try #require(account.thumbnails)) }
        #expect(account.thumbnails?.exec("PRAGMA wal_checkpoint(TRUNCATE)") == true)
        let bytes = try FileHandle(forWritingTo: file)
        try bytes.seek(toOffset: 4_096)
        try bytes.write(contentsOf: Data(repeating: 0xFF, count: 150_000))
        try bytes.close()
        let late = try #require(Mirror(url: mirror))
        _ = late.thumbnails?.sealed("v1")
        _ = late.letGo(of: ["family"])
        #expect(late.letGo(of: ["family"]))
        try keep("w", in: try #require(late.thumbnails))
        #expect(late.thumbnails?.sealed("w") != nil)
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

    /*
     * Two rows ask together and one scrolls away. Fails if it isn't told at once, if the other gets no picture then, or if the
     * server is asked for what nobody waits for any more.
     */
    @Test func aCancelledRowHearsSoAtOnceAndIsntAskedFor() async throws {
        let asked = Asked()
        let addresses = ThumbnailAddresses(pause: .milliseconds(300)) { workspace, versions in
            asked.lock.withLock { asked.batches.append(versions.count) }
            if workspace == "slow" {
                do { try await Task.sleep(for: .seconds(60)) } catch {
                    asked.lock.withLock { asked.stopped += 1 }
                    throw error
                }
            }
            return ThumbnailUrls(urls: versions.map { .init(versionId: $0, url: "at-\($0)") })
        }
        let (gone, stays, alone, slow) = (Task { try await addresses.address(of: "gone", in: "own") }, Task { try await addresses.address(of: "stays", in: "own") },
                                          Task { try await addresses.address(of: "alone", in: "other") }, Task { try await addresses.address(of: "slow", in: "slow") })
        try await Task.sleep(for: .milliseconds(100))
        let clock = ContinuousClock()
        let began = clock.now
        gone.cancel()
        alone.cancel()
        await #expect(throws: CancellationError.self) { try await gone.value }
        await #expect(throws: CancellationError.self) { try await alone.value }
        #expect(clock.now - began < .milliseconds(150), "it waited for the others")
        #expect(try await stays.value == "at-stays")
        while asked.lock.withLock({ asked.batches.count }) < 2 { try await Task.sleep(for: .milliseconds(10)) }
        slow.cancel()
        await #expect(throws: CancellationError.self) { try await slow.value }
        #expect(clock.now - began < .seconds(30), "it waited for the server")
        while asked.lock.withLock({ asked.stopped }) == 0, clock.now - began < .seconds(10) { try await Task.sleep(for: .milliseconds(10)) }
        #expect(asked.lock.withLock { asked.stopped } == 1, "the server is still asked")
        #expect(asked.lock.withLock { asked.batches } == [1, 1])
    }

    /* Fails if what is held grows with the list, if one just asked for goes, or if they go one at every row. */
    @Test func whatAListHoldsHasALimit() {
        var asked = LastAsked<Int>(limit: 100)
        var held: Set<Int> = []
        var cuts = 0
        for n in 0 ..< 1_000 {
            asked.ask(n)
            asked.ask(3)
            let landed = asked.land(n)
            #expect(landed.wanted)
            cuts += landed.gone.isEmpty ? 0 : 1
            held = held.subtracting(landed.gone).union([n])
            #expect(held.count <= 101)
        }
        #expect(held.isSuperset(of: [3, 950, 999]) && !held.contains(800) && cuts < 50)
        held.subtract(asked.allBut(2))
        #expect(held == [3, 999])
    }

    /*
     * A long list scrolled faster than its pictures come: all are asked for before the first is there. Fails if one that was let
     * go of on its way is held all the same, which nothing ever lets go of again.
     */
    @Test func whatLandsLateIsHeldOnlyWhileItIsWanted() {
        var asked = LastAsked<Int>(limit: 400)
        var held: Set<Int> = []
        for n in 0 ..< 1_500 { asked.ask(n) }
        for n in 0 ..< 1_500 {
            let landed = asked.land(n)
            held.subtract(landed.gone)
            if landed.wanted { held.insert(n) }
        }
        #expect(held == Set(1_200 ..< 1_500))
        held.subtract(asked.allBut(100))
        #expect(held == Set(1_400 ..< 1_500))
    }

    /*
     * What is drawn asks again each time some were let go of, so a full screen of tiles on a large display must fit. Fails if
     * that goes on without end: let go of, asked for again, others let go of.
     */
    @Test func aFullScreenComesToRest() {
        var asked = LastAsked<Int>()
        for n in 0 ..< 5_000 { asked.ask(n); _ = asked.land(n) }
        func rounds() -> Int {
            for round in 1 ... 10 {
                for n in 4_300 ..< 4_950 { asked.ask(n) }
                if (4_300 ..< 4_950).allSatisfy({ asked.land($0).gone.isEmpty }) { return round }
            }
            return .max
        }
        #expect(rounds() <= 2)
        _ = asked.allBut(100)
        #expect(rounds() <= 2)
    }

    /* The app and the extension both find the file damaged. Fails if the later one takes away the good one the other began since, or goes on with its own. */
    @Test func aFileBegunAgainByAnotherProcessIsLeftAndUsed() throws {
        try Data(repeating: 65, count: 8_192).write(to: file)
        let late = try open()
        #expect(late.broken)
        let other = try #require(Mirror(url: mirror)?.thumbnails)
        try keep("v", in: other)
        #expect(!late.throwAway())
        #expect(try open().sealed("v") != nil)
        // And one that wasn't damaged, thrown away by the other: what is let go of must go where the others keep it.
        let account = try #require(Mirror(url: mirror))
        #expect(account.thumbnails != nil && other.throwAway())
        try keep("theirs", of: "family", in: try open())
        #expect(account.letGo(of: ["family"]))
        #expect(try open().sealed("theirs") == nil)
    }

    /* Another process is still reading as the account leaves. Fails if the sign-out counts as done while the pictures' bytes are in a file beside. */
    @Test func aSignOutLeavesNothingBesideTheFile() throws {
        let store = try open()
        try store.keep("v", of: "w", Data("sealed-picture".utf8) + Data(repeating: 7, count: 8_000), gate: gate, asked: store.letGoes)
        func left() -> Bool {
            ["", "-wal", "-journal"].contains { (try? Data(contentsOf: URL(fileURLWithPath: file.path + $0)))?.range(of: Data("sealed-picture".utf8)) != nil }
        }
        #expect(left())
        var reader: OpaquePointer?
        try #require(sqlite3_open(file.path, &reader) == SQLITE_OK)
        defer { sqlite3_close(reader) }
        try #require(sqlite3_exec(reader, "BEGIN; SELECT count(*) FROM kept", nil, nil, nil) == SQLITE_OK)
        let account = try #require(Mirror(url: mirror))
        #expect(!account.wipe() || !left())
        try #require(sqlite3_exec(reader, "COMMIT", nil, nil, nil) == SQLITE_OK)
        #expect(account.wipe())
        #expect(!left())
    }

    private final class Asked: @unchecked Sendable {
        let lock = NSLock()
        var batches: [Int] = []
        var stopped = 0
    }
}
