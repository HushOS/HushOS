import Foundation
import HushOSCore
import Network
import Testing
@testable import HushOSKit

#if os(macOS)
/* A large file saved from the Files app, as LargeDownloadTests has one come down: in a process of its own, no chunk ever whole in memory. */
@Suite struct LargeSaveTests {
    @Test func aLargeFileGoesUpWithoutAChunkInMemory() async {
        LargeDownloadTests.plainMalloc()
        await #expect(processExitsWith: .success) { try await LargeSaveTests.measure() }
    }

    /* No room for a whole part. Fails if what was sealed so far is sent, stays on the phone, or its room at the server stays reserved. */
    @Test func aSaveTheDiskHasNoRoomForSendsNothingAndLeavesNothing() async {
        await #expect(processExitsWith: .success) {
            let folder = FileManager.default.temporaryDirectory.appendingPathComponent("full-\(UUID().uuidString)", isDirectory: true)
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            defer { try? FileManager.default.removeItem(at: folder) }
            let file = try LargeFile.written(8 << 20, to: folder.appendingPathComponent("Large.raw"))
            let server = try FakeDrive()
            let vault = try await OnFakeDrive.RotationTests().readyVault(server)
            _ = try await vault.listChildren(of: server.root)
            // No file of this process grows past 4 MB from here: a write fails half way, as on a full phone.
            signal(SIGXFSZ, SIG_IGN)
            var most = rlimit()
            getrlimit(RLIMIT_FSIZE, &most)
            most.rlim_cur = 4 << 20
            try #require(setrlimit(RLIMIT_FSIZE, &most) == 0)
            await #expect(throws: (any Error).self) { try await vault.upload(fileURL: file, name: "Large.raw", mime: nil, in: server.a, replacing: nil) }
            #expect(server.begins.count == 1 && server.stored.isEmpty && server.completed.isEmpty && server.aborted.count == 1)
            #expect(LargeSaveTests.left.isEmpty)
        }
    }

    /* Sealed parts this process left in its temporary folder. */
    static var left: [String] { ((try? FileManager.default.contentsOfDirectory(atPath: AppGroup.temporary.path)) ?? []).filter { $0.hasPrefix(TemporaryCopies.partPrefix) } }

    static func measure() async throws {
        try #require(getenv("MallocLargeCache") != nil)
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("large-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let size: UInt64 = 32 << 20 + 4096
        let file = try LargeFile.written(size, to: folder.appendingPathComponent("Large.raw"))
        let store = try await LoopbackUploads(into: folder)
        let server = try FakeDrive()
        server.storeAt = store.url
        let vault = try await OnFakeDrive.RotationTests().readyVault(server)
        try await vault.useMirrorOfItsOwn()
        await vault.adopt(accountKey: try randomBytes(length: 32))
        _ = try await vault.listChildren(of: server.root)
        // A small one first: what any save takes is not what a large one takes.
        let small = folder.appendingPathComponent("Small.txt")
        try Data("small".utf8).write(to: small)
        _ = try await vault.add(DiskContents(file: small, mime: nil, thumbnail: nil), name: "Small.txt", in: server.a) { _, _ in }

        let before = Footprint.now
        let peak = Footprint.Peak()
        let steps = LockedSteps()
        let began = Date()
        // What DiskSaver does for `addFromDisk`, which asks about names first on a Mac alone.
        let contents = DiskContents(file: file, mime: nil, thumbnail: Data("a picture".utf8)) { _ in steps.add(Footprint.now) }
        let saved = try await vault.add(contents, name: "Large.raw", in: server.a) { _, version in _ = contents.stamp(as: version) }.file
        let took = Date().timeIntervalSince(began)
        let most = peak.stop()
        let after = steps.all.map { ($0 - before) >> 10 }
        #expect(most - before < LargeDownloadTests.most, "\((most - before) >> 10) KB more at the most; after each chunk \(after) KB; at first \(before >> 10) KB; \(took) s")
        #expect(Self.left.isEmpty)
        try await Self.matches(saved, size, vault, server.begins.count, store)
    }

    /* Every part at the store is what the core seals in one go, the thumbnail behind the last. */
    private static func matches(_ item: Opened, _ size: UInt64, _ vault: Vault, _ begun: Int, _ store: LoopbackUploads) async throws {
        let content = try await vault.openVersion(item).content
        let count = try contentLayout(suite: content.suite, plaintextSize: size, thumbnailBytes: content.thumbnailBytes).chunkCount
        #expect(begun == 2 && store.sent.count == Int(count) + 1)
        for index in 0 ..< count {
            try autoreleasepool {
                let stored = try Data(contentsOf: store.sent[Int(index) + 1])
                let whole = try chunkEncrypt(content: content, index: index, plaintext: LargeFile.plain(index, Int(chunkLength(plaintextSize: size, index: index))))
                #expect(stored.prefix(whole.count) == whole, "chunk \(index)")
                let behind = stored.dropFirst(whole.count)
                #expect(index + 1 == count ? try thumbnailDecrypt(content: content, fetched: Data(behind)) == Data("a picture".utf8) : behind.isEmpty)
            }
        }
    }
}

extension LargeFile {
    /* The file itself, a chunk at a time. */
    static func written(_ size: UInt64, to url: URL) throws -> URL {
        FileManager.default.createFile(atPath: url.path, contents: nil)
        let handle = try FileHandle(forWritingTo: url)
        defer { try? handle.close() }
        for index in 0 ... size / (8 << 20) { try autoreleasepool { try handle.write(contentsOf: plain(index, Int(chunkLength(plaintextSize: size, index: index)))) } }
        return url
    }
}
#endif

extension OnFakeDrive {
@Suite struct SealedPartTests {
    private let folder = FileManager.default.temporaryDirectory.appendingPathComponent("parts-\(UUID().uuidString)", isDirectory: true)

    private func ready(_ server: FakeDrive) async throws -> Vault {
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let vault = try await RotationTests().readyVault(server)
        await vault.withoutPauses()
        _ = try await vault.listChildren(of: server.root)
        return vault
    }

    /*
     * The connection drops after a whole part, and by then the file holds other bytes. Fails if the part is sealed again from it:
     * two plaintexts under one nonce, which gives both away.
     */
    @Test func aPartSentAgainIsTheVerySameBytes() async throws {
        let server = try FakeDrive()
        let vault = try await ready(server)
        defer { try? FileManager.default.removeItem(at: folder) }
        let store = try await LoopbackUploads(into: folder)
        server.storeAt = store.url
        let before = LargeFile.plain(0, 600_000), file = folder.appendingPathComponent("a.raw")
        try before.write(to: file)
        store.drops(1)
        store.whenAllCame { if $0 == 0 { try? Data(before.reversed()).write(to: file) } }
        let made = try await vault.upload(fileURL: file, name: "a.raw", mime: nil, in: server.a, replacing: nil)
        let sent = try store.sent.map { try Data(contentsOf: $0) }
        #expect(sent.count == 2 && sent.first == sent.last && server.begins.count == 1)
        let content = try await vault.openVersion(made).content
        #expect(try chunkDecrypt(content: content, index: 0, ciphertext: try #require(sent.last)) == before)
    }

    /* Its second chunk changes, or goes, while the first is on its way. */
    @Test(arguments: [false, true]) func aFileThatChangesWhileItIsReadIsNeverHalfOfEach(shrinks: Bool) async throws {
        let server = try FakeDrive()
        let vault = try await ready(server)
        defer { try? FileManager.default.removeItem(at: folder) }
        let chunk = 8 << 20, file = folder.appendingPathComponent("a.raw")
        let first = LargeFile.plain(0, chunk), last = LargeFile.plain(1, 100_000), other = LargeFile.plain(2, 100_000)
        try (first + last).write(to: file)
        server.onPart = { [unowned server] _ in
            guard server.begins.count == 1, server.stored.count == 1, let handle = try? FileHandle(forWritingTo: file) else { return }
            if shrinks { try? handle.truncate(atOffset: UInt64(chunk + 50_000)) } else {
                try? handle.seek(toOffset: UInt64(chunk))
                try? handle.write(contentsOf: other)
            }
            try? handle.close()
        }
        if shrinks {
            await #expect(throws: DriveAPIError.self) { try await vault.upload(fileURL: file, name: "a.raw", mime: nil, in: server.a, replacing: nil) }
            #expect(server.stored.count == 1 && server.completed.isEmpty && server.aborted.count == 1)
            return
        }
        let made = try await vault.upload(fileURL: file, name: "a.raw", mime: nil, in: server.a, replacing: nil)
        #expect(server.begins.count == 2 && server.aborted.count == 1 && server.completed.count == 1)
        let content = try await vault.openVersion(made).content, id = try #require(server.completed.last)
        for (index, plain) in [first, other].enumerated() {
            #expect(try chunkDecrypt(content: content, index: UInt64(index), ciphertext: try #require(server.stored["\(id)/\(index + 1)"])) == plain, "chunk \(index)")
        }
    }

    /* Fails if a save that was cancelled goes on sealing, or leaves what it sealed. */
    @Test func aCancelledPartStopsAndLeavesNothing() async throws {
        let vault = try await ready(try FakeDrive())
        defer { try? FileManager.default.removeItem(at: folder) }
        let file = folder.appendingPathComponent("a.raw"), part = folder.appendingPathComponent("part-1")
        try LargeFile.plain(0, 1 << 20).write(to: file)
        let content = Content(workspaceId: UUID().uuidString.lowercased(), objectId: UUID().uuidString.lowercased(), suite: HushOSCore.contentSuite(),
                              key: try randomBytes(length: 32), nonce: try randomBytes(length: 16), plaintextSize: 1 << 20, thumbnailBytes: 0)
        let reader = try Vault.PlainReader(.file(file))
        defer { reader.close() }
        let sealing = Task {
            withUnsafeCurrentTask { $0?.cancel() }
            try await vault.sealPart(content, of: (1, 8 << 20), index: 0, from: reader, thumbnail: nil, into: part, asking: {})
        }
        await #expect(throws: CancellationError.self) { try await sealing.value }
        #expect(try FileManager.default.contentsOfDirectory(atPath: folder.path) == ["a.raw"])
    }

    /* The app was stopped while a file was on its way from one drive into another. Fails if the readable file stays on the phone. */
    @Test func aStartTakesWhatACopyOrAMoveLeft() throws {
        for name in ["copy-1", "move-1"] { try FileManager.default.createDirectory(at: folder.appendingPathComponent(name), withIntermediateDirectories: true) }
        defer { try? FileManager.default.removeItem(at: folder) }
        TemporaryCopies.sweep(in: folder)
        #expect(try FileManager.default.contentsOfDirectory(atPath: folder.path).isEmpty)
    }

    /* Two extensions share a temporary folder's sweeps: one that starts leaves the part the other is sending, and takes what a killed one left. */
    @Test func aStartTakesOnlyOldPartsAway() throws {
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        for name in ["part-old", "part-new"] { try Data("sealed".utf8).write(to: folder.appendingPathComponent(name)) }
        try FileManager.default.setAttributes([.modificationDate: Date().addingTimeInterval(-25 * 3600)], ofItemAtPath: folder.appendingPathComponent("part-old").path)
        TemporaryCopies.sweep(in: folder)
        #expect(try FileManager.default.contentsOfDirectory(atPath: folder.path) == ["part-new"])
    }
}
}

extension DriveAPI {
    /* As the queue's tests hold a part. */
    func putPart(_ url: URL, data: Data) async throws -> String {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("put-\(UUID().uuidString)")
        try data.write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        return try await putPart(url, file: file)
    }
}

/* The store parts are PUT to, over this Mac's own network. What came of each PUT is a file, in the order they came. */
final class LoopbackUploads: @unchecked Sendable {
    private let listener: NWListener
    private let queue = DispatchQueue(label: "loopback-uploads")
    private let folder: URL
    private(set) var url = ""
    private let lock = NSLock()
    private var files: [URL] = []
    private var dropping = 0
    private var hook: (@Sendable (Int) -> Void)?

    var sent: [URL] { lock.withLock { files } }
    /* The next so many PUTs lose their connection once all of it came, before the answer. */
    func drops(_ count: Int) { lock.withLock { dropping = count } }
    /* Called with which PUT it is, once all of it came. */
    func whenAllCame(_ hook: @escaping @Sendable (Int) -> Void) { lock.withLock { self.hook = hook } }

    init(into folder: URL) async throws {
        self.folder = folder
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        listener = try NWListener(using: parameters)
        listener.newConnectionHandler = { [weak self] connection in
            guard let self else { return connection.cancel() }
            connection.start(queue: self.queue)
            self.head(connection, Data())
        }
        let states = AsyncThrowingStream<UInt16, Error> { [listener] states in
            listener.stateUpdateHandler = { state in
                switch state {
                case .ready: states.yield(listener.port?.rawValue ?? 0)
                case .failed(let error), .waiting(let error): states.finish(throwing: error)
                default: break
                }
            }
        }
        listener.start(queue: queue)
        var ports = states.makeAsyncIterator()
        let port = try #require(try await ports.next())
        listener.stateUpdateHandler = nil
        url = "http://127.0.0.1:\(port)/store"
    }

    deinit { listener.cancel() }

    private func head(_ connection: NWConnection, _ before: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 16 << 10) { data, _, ended, error in
            let read = before + (data ?? Data())
            guard let end = read.range(of: Data("\r\n\r\n".utf8)) else {
                guard !ended, error == nil, read.count < 64 << 10 else { return connection.cancel() }
                return self.head(connection, read)
            }
            let line = String(decoding: read[..<end.lowerBound], as: UTF8.self).split(whereSeparator: \.isNewline).first { $0.lowercased().hasPrefix("content-length:") }
            guard let length = line?.split(separator: ":").last.flatMap({ Int($0.trimmingCharacters(in: .whitespaces)) }) else { return connection.cancel() }
            let (number, url) = self.lock.withLock {
                self.files.append(self.folder.appendingPathComponent("put-\(self.files.count)"))
                return (self.files.count - 1, self.files[self.files.count - 1])
            }
            FileManager.default.createFile(atPath: url.path, contents: nil)
            guard let file = try? FileHandle(forWritingTo: url) else { return connection.cancel() }
            self.body(connection, file, Data(read[end.upperBound...]), left: length, number)
        }
    }

    private func body(_ connection: NWConnection, _ file: FileHandle, _ bytes: Data, left: Int, _ number: Int) {
        try? file.write(contentsOf: bytes)
        let left = left - bytes.count
        guard left <= 0 else {
            return connection.receive(minimumIncompleteLength: 1, maximumLength: 64 << 10) { data, _, _, error in
                guard let data, error == nil else { return connection.cancel() }
                self.body(connection, file, data, left: left, number)
            }
        }
        try? file.close()
        lock.withLock { hook }?(number)
        guard lock.withLock({ dropping -= 1; return dropping < 0 }) else { return connection.cancel() }
        connection.send(content: Data("HTTP/1.1 200 OK\r\nETag: \"part\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".utf8), completion: .contentProcessed { _ in connection.cancel() })
    }
}
