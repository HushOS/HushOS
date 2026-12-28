import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/* A download that never has a chunk in memory, against a store on this Mac's own network: cut off, damaged, taken away. */
@Suite struct SealedChunkTests {
    static let chunk = 8 << 20

    struct Bench {
        let folder: URL
        let object: URL
        let opened: OpenedVersion
        let store: LoopbackStore
        let api: DriveAPI
        var out: URL { folder.appendingPathComponent("out/content") }
        var part: URL { out.appendingPathExtension("part") }
        var partSize: Int { (try? FileManager.default.attributesOfItem(atPath: part.path)[.size] as? Int) ?? -1 }

        /* Two whole chunks, a short one, and a thumbnail behind them. */
        init() async throws {
            folder = FileManager.default.temporaryDirectory.appendingPathComponent("sealed-chunks-\(UUID().uuidString)", isDirectory: true)
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            object = folder.appendingPathComponent("object")
            let content = Content(workspaceId: UUID().uuidString.lowercased(), objectId: UUID().uuidString.lowercased(), suite: contentSuite(), key: try randomBytes(length: 32),
                                  nonce: try randomBytes(length: 16), plaintextSize: UInt64(2 * SealedChunkTests.chunk + 4096), thumbnailBytes: 500)
            try LargeFile.seal(content, to: object)
            opened = OpenedVersion(content: content, versionId: "v")
            store = try await LoopbackStore(object)
            api = DriveAPI(session: .init(origin: "https://store.test", token: "t", userId: "u"))
        }

        func download(sealed: Bool = false, gate: FamilyCopyGate? = nil) async throws {
            let layout = try opened.layout, url = try #require(URL(string: store.url))
            try await Resumable.download(to: out, count: layout.chunkCount, chunkBytes: layout.chunkBytes + (sealed ? layout.tagBytes : 0), online: { true }, sleep: { _ in }, gate: gate) { index in
                try await SealedChunk.fetch(api, url, opened, index, sealed: sealed, gate: gate)
            }
        }

        func change(at offset: Int) throws {
            let handle = try FileHandle(forUpdating: object)
            defer { try? handle.close() }
            try handle.seek(toOffset: UInt64(offset))
            let byte = try #require(try handle.read(upToCount: 1)?.first)
            try handle.seek(toOffset: UInt64(offset))
            try handle.write(contentsOf: Data([byte ^ 1]))
        }

        func done() { store.beforePiece(nil); try? FileManager.default.removeItem(at: folder) }
    }

    /* Cancelled in the middle of the second chunk. Fails if part of that chunk is on the disk, or if the first one is asked for again. */
    @Test func aCancelledDownloadGoesOnFromItsLastWholeChunk() async throws {
        let b = try await Bench()
        defer { b.done() }
        let second = Self.chunk + 16
        let going = Task { try await b.download() }
        b.store.beforePiece { if $0 > second + Self.chunk / 2 { going.cancel() } }
        await #expect(throws: CancellationError.self) { try await going.value }
        #expect(b.partSize == Self.chunk && !FileManager.default.fileExists(atPath: b.out.path))

        b.store.beforePiece(nil)
        try await b.download()
        #expect(b.store.asked == [0, second, second, 2 * second])
        #expect(try LargeFile.matches(b.out, size: b.opened.content.plaintextSize))
    }

    /* Fails if any of a chunk that doesn't prove is written, where a later try would take it for the file's. */
    @Test func nothingOfADamagedOrCutChunkIsWritten() async throws {
        let b = try await Bench()
        defer { b.done() }
        // In the second chunk's last bytes: everything before them opened, if anything opened early.
        try b.change(at: 2 * (Self.chunk + 16) - 20)
        await #expect(throws: CoreError.self) { try await b.download() }
        #expect(b.partSize == Self.chunk)
        try b.change(at: 2 * (Self.chunk + 16) - 20)

        b.store.answersShort(by: 1)
        await #expect(throws: CoreError.self) { try await b.download() }
        #expect(b.partSize == Self.chunk && !FileManager.default.fileExists(atPath: b.out.path))

        b.store.answersShort(by: 0)
        try await b.download()
        #expect(try LargeFile.matches(b.out, size: b.opened.content.plaintextSize))
    }

    /* What is kept on the phone is the object as the server has it, thumbnail and all, each chunk proven all the same. */
    @Test func aKeptFileIsTheObjectByteForByte() async throws {
        let b = try await Bench()
        defer { b.done() }
        try await b.download(sealed: true)
        #expect(FileManager.default.contentsEqual(atPath: b.out.path, andPath: b.object.path))

        try FileManager.default.removeItem(at: b.out)
        try b.change(at: Self.chunk + 16 + 5)
        await #expect(throws: CoreError.self) { try await b.download(sealed: true) }
        #expect(b.partSize == Self.chunk + 16)
    }

    /* The family is let go of while a chunk is on its way. Fails if the rest of the chunk still comes down, or anything is left. */
    @Test func aFamilyLetGoOfEndsTheChunkThatIsComing() async throws {
        let b = try await Bench()
        defer { b.done() }
        let family = UUID().uuidString.lowercased()
        let gate = TemporaryCopies.copyGate(familyWorkspace: family, account: CopyEpoch())
        let (second, folder) = (Self.chunk + 16, b.folder)
        b.store.beforePiece { if $0 == second + (1 << 20) { TemporaryCopies.forgetFamily([family], in: folder) } }
        await #expect(throws: FamilyFailure.self) { try await b.download(gate: gate) }
        #expect(b.store.sent < 2 * second)
        #expect(b.partSize == Self.chunk && !FileManager.default.fileExists(atPath: b.out.path))
    }

    /* Nor is the rest of a chunk written that is being written as the family goes. */
    @Test func aFamilyLetGoOfEndsTheChunkThatIsBeingWritten() async throws {
        struct Pieces: DownloadedChunk {
            let between: @Sendable () -> Void
            func write(_ take: (Data) throws -> Void) throws { try take(Data("ab".utf8)); between(); try take(Data("cd".utf8)) }
        }
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("sealed-chunks-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let family = UUID().uuidString.lowercased()
        let out = folder.appendingPathComponent("content")
        await #expect(throws: FamilyFailure.self) {
            try await Resumable.download(to: out, count: 1, chunkBytes: 4, gate: TemporaryCopies.copyGate(familyWorkspace: family, account: CopyEpoch())) { _ in
                Pieces { TemporaryCopies.forgetFamily([family], in: folder) }
            }
        }
        #expect(try Data(contentsOf: out.appendingPathExtension("part")) == Data("ab".utf8))
    }

    /* A store that sends on past the range it was asked for is cut off: no more than was asked for reaches the disk. */
    @Test func aStoreThatSendsMoreThanWasAskedForIsCutOff() async throws {
        let b = try await Bench()
        defer { b.done() }
        let taken = LockedSteps()
        b.store.answersShort(by: -(4 << 20))
        await #expect(throws: DriveAPIError.self) {
            try await b.api.range(try #require(URL(string: b.store.url)), ByteRange(start: 0, end: 999_999)) { taken.add($0.count) }
        }
        #expect(taken.all.reduce(0, +) <= 1_000_000)
    }

    /* The phone is full in the middle of a chunk. Fails if that is told as anything else: a cut chunk reads as a damaged file. */
    @Test func aFullDiskIsSaidAsItIs() async throws {
        let b = try await Bench()
        defer { b.done() }
        let error = await #expect(throws: CocoaError.self) {
            try await b.api.range(try #require(URL(string: b.store.url)), ByteRange(start: 0, end: 999_999)) { _ in throw CocoaError(.fileWriteOutOfSpace) }
        }
        #expect(error?.code == .fileWriteOutOfSpace)
    }
}

/* What Files' many calls for small pictures wait in. */
@Suite struct TurnsTests {
    /* Fails if a third runs beside the two, or if somebody who gave up waiting takes a turn, or the last one never gets one. */
    @Test(.timeLimit(.minutes(1))) func noMoreThanTheLimitAtOnceAndNoTurnIsLost() async throws {
        let turns = Turns(2)
        let (open, gate) = AsyncStream.makeStream(of: Void.self)
        let (began, begin) = AsyncStream.makeStream(of: Int.self)
        let first = Task { try await turns.run { begin.yield(1); for await _ in open { break } } }
        let second = Task { try await turns.run { begin.yield(2); try await Task.sleep(for: .seconds(600)) } }
        var starts = began.makeAsyncIterator()
        var running: Set<Int> = []
        for _ in 0 ..< 2 { running.insert(await starts.next() ?? 0) }
        #expect(running == [1, 2])
        let third = Task { try await turns.run { _ = begin.yield(3) } }
        while await turns.waitingCount < 1 { try Task.checkCancellation(); await Task.yield() }
        let fourth = Task { try await turns.run { _ = begin.yield(4) } }
        while await turns.waitingCount < 2 { try Task.checkCancellation(); await Task.yield() }
        third.cancel()
        while await turns.waitingCount > 1 { try Task.checkCancellation(); await Task.yield() }
        await #expect(throws: CancellationError.self) { try await third.value }
        second.cancel()
        await #expect(throws: CancellationError.self) { try await second.value }
        // Required: waiting for one whose turn was lost never ends.
        try #require(await starts.next() == 4)
        try await fourth.value
        gate.yield()
        try await first.value
        // Both turns are back: two more run at once.
        let (a, b) = (Task { try await turns.run { begin.yield(5); try await Task.sleep(for: .seconds(600)) } }, Task { try await turns.run { begin.yield(6); try await Task.sleep(for: .seconds(600)) } })
        running = []
        for _ in 0 ..< 2 { running.insert(await starts.next() ?? 0) }
        #expect(running == [5, 6])
        a.cancel(); b.cancel()
    }

    /* Cancelled in the moment the turn before it ends: whichever is heard first, it doesn't run. Many times, as the two race. */
    @Test(.timeLimit(.minutes(5))) func whoGaveUpDoesNotRunWhenTheTurnComes() async throws {
        let ran = LockedSteps()
        for _ in 0 ..< 500 {
            let turns = Turns(1)
            let (open, gate) = AsyncStream.makeStream(of: Task<Void, Error>.self)
            let holding = Task { try await turns.run { for await waiter in open { waiter.cancel(); break } } }
            while await turns.freeCount > 0 { try Task.checkCancellation(); await Task.yield() }
            let waiter = Task { try await turns.run { ran.add(1) } }
            while await turns.waitingCount < 1 { try Task.checkCancellation(); await Task.yield() }
            gate.yield(waiter)
            try await holding.value
            _ = try? await waiter.value
        }
        #expect(ran.all.isEmpty)
    }

    /* One picture that can't be had is said to be that, and the rest come. */
    @Test func aPictureThatFailsDoesntStopTheRest() async throws {
        var told: [String] = []
        try await FilesPictures.serve([1, 2, 3]) { id in
            if id == 2 { throw CocoaError(.fileNoSuchFile) }
            return Data([UInt8(id)])
        } answer: { id, got in told.append("\(id) \((try? got.get())?.count ?? -1)") }
        #expect(told == ["1 1", "2 -1", "3 1"])
    }

    /* Files cancels while a picture is on its way. Fails if that is told as the picture's failure, or the request ends as if all had come. */
    @Test func aCancelledRequestEndsAsCancelledAndTellsNothingMore() async throws {
        let told = LockedSteps()
        let (began, begin) = AsyncStream.makeStream(of: Void.self)
        let request = Task {
            try await FilesPictures.serve([1, 2, 3]) { id in
                if id == 1 { return Data() }
                begin.yield()
                try? await Task.sleep(for: .seconds(600))
                // As a request that was cut off may put it.
                throw DriveAPIError.transport("cut off")
            } answer: { id, _ in told.add(id) }
        }
        for await _ in began { break }
        request.cancel()
        await #expect(throws: CancellationError.self) { try await request.value }
        #expect(told.all == [1])
    }
}
