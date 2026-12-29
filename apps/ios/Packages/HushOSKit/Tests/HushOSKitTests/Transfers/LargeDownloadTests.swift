import Foundation
import HushOSCore
import Network
import Testing
@testable import HushOSKit

#if os(macOS)
/*
 * iOS ends a Files extension that passes 20 MB, and a stored chunk is 8 MB. So a large file has to come down with no chunk ever
 * whole in memory. Each test runs in a process of its own, where nothing else takes memory: what is measured is the download.
 */
@Suite struct LargeDownloadTests {
    /* Well under one chunk: a chunk held once, twice or left behind passes it, however slow the Mac is. */
    static let most = 5 << 20

    @Test func aLargeFamilyFileComesDownWithoutAChunkInMemory() async {
        Self.plainMalloc()
        await #expect(processExitsWith: .success) { try await LargeDownloadTests.measure(family: true) }
    }

    @Test func aLargeFileOfTheirOwnComesDownWithoutAChunkInMemory() async {
        Self.plainMalloc()
        await #expect(processExitsWith: .success) { try await LargeDownloadTests.measure(family: false) }
    }

    /*
     * The same out of the copy this phone keeps, as the Files extension opens it, with the server there and without. Fails if a
     * chunk of the copy is ever whole in memory, or if any of it is fetched.
     */
    @Test func aLargeKeptFamilyFileOpensInFilesWithoutAChunkInMemory() async {
        Self.plainMalloc()
        await #expect(processExitsWith: .success) { try await LargeDownloadTests.measureKept(.family) }
    }

    @Test func aLargeKeptFileOfTheirOwnOpensInFilesWithoutAChunkInMemory() async {
        Self.plainMalloc()
        await #expect(processExitsWith: .success) { try await LargeDownloadTests.measureKept(.own) }
    }

    static func measureKept(_ drive: OnFakeDrive.FilesKeptTests.Drive) async throws {
        try #require(getenv("MallocLargeCache") != nil)
        let world = try await OnFakeDrive.FilesKeptTests.World(drive)
        defer { world.done() }
        let large = try LargeFile(of: world.family, family: drive == .family, chunks: 4, at: world.base.appendingPathComponent("large"))
        world.server.put(large.node)
        try await Offline.$home.withValue(world.home) {
            try world.synced([world.top, large.node])
            let place = try #require(KeptPlace(workspace: world.workspace, node: large.node.id, version: large.content.version, family: drive == .family ? world.family.groupId : nil))
            let part = try world.store().partial(place, large.content.content)
            try FileManager.default.copyItem(at: large.object, to: part)
            let card = CopyCard(content: large.content.content, name: "Large.raw", mime: nil, modified: nil, sealedHere: false, metadataVersion: large.node.metadataVersion)
            _ = try world.store().place(card, at: place, try world.storeKey(), RunControl(watchdogMillis: 30_000, clock: nil))
            for online in [true, false] {
                if online {
                    if drive == .own { try await world.phone.vault.open(world.top); try await world.phone.vault.open(large.node) } else { _ = try await world.source.children(of: world.top.ref) }
                } else { world.offline() }
                let before = Footprint.now
                let peak = Footprint.Peak()
                let file = drive == .own ? try await world.phone.vault.contentsForFiles(large.node.id, in: world.downloads, allowed: {}).file
                    : try await world.source.download(large.node.ref).file
                let most = peak.stop()
                #expect(most - before < Self.most, "\(drive), online \(online): \((most - before) >> 10) KB more at the most")
                #expect(world.stored == 0)
                #expect(try LargeFile.matches(file, size: large.size))
                try FileManager.default.removeItem(at: world.downloads)
            }
        }
    }

    /* A Mac's malloc keeps large blocks that were freed, and hands them out again: what the test sealed would hide what the download takes. */
    static func plainMalloc() { setenv("MallocLargeCache", "0", 1) }

    static func measure(family: Bool) async throws {
        try #require(getenv("MallocLargeCache") != nil)
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("large-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let f = try await onLargeStack { try FamilyFixture() }
        let server = f.server(chain: [f.r1, f.r2], pin: try f.pin(through: [f.r1, f.r2]))
        let large = try LargeFile(of: f, family: family, chunks: 4, at: folder.appendingPathComponent("object"))
        server.put(large.node)
        let store = try await LoopbackStore(large.object)
        let url = store.url
        server.keptRoute = { _, rest, _, _ in rest.first == "versions" && rest.last == "url" ? (200, ["url": url, "urlExpiresAt": "2036-10-19T11:00:00.000Z"]) : nil }
        let phone = try await f.phone(server)
        defer { phone.done() }
        try await phone.vault.open(f.personalRoot)
        if !family { try await phone.vault.open(large.node) }
        if family {
            guard case .accepted = await phone.sync.sync(f.summary) else { Issue.record("not accepted"); return }
            _ = try await phone.vault.listChildren(of: f.rootId, in: f.workspaceId)
        }

        let before = Footprint.now
        let peak = Footprint.Peak()
        let steps = LockedSteps()
        let file = folder.appendingPathComponent("out/content")
        let began = Date()
        try await phone.vault.download(large.node.id, ref: family ? large.node.ref : nil, to: file) { _ in steps.add(Footprint.now) }
        let took = Date().timeIntervalSince(began)
        let most = peak.stop()
        let after = steps.all.map { ($0 - before) >> 10 }
        #expect(most - before < Self.most, "\(family ? "family" : "own"): \((most - before) >> 10) KB more at the most; after each chunk \(after) KB; at first \(before >> 10) KB; \(took) s")
        #expect(steps.all.count == 5)
        #expect(try LargeFile.matches(file, size: large.size))
    }
}

#endif

/* A file of `chunks` whole chunks and a few bytes, sealed as an upload seals it, a chunk at a time into `object`. */
struct LargeFile {
    let node: NodeView
    let object: URL
    let size: UInt64
    let content: (version: String, content: Content)

    /* A chunk's plaintext: its bytes say where in the file they are, so two chunks changed over are not the file. */
    static func plain(_ index: UInt64, _ length: Int) -> Data {
        var data = Data(count: length)
        data.withUnsafeMutableBytes { raw in
            let words = raw.bindMemory(to: UInt64.self)
            for at in words.indices { words[at] = (index << 32 | UInt64(at)) &* 0x9E37_79B9_7F4A_7C15 }
        }
        return data
    }

    static func matches(_ file: URL, size: UInt64) throws -> Bool {
        let handle = try FileHandle(forReadingFrom: file)
        defer { try? handle.close() }
        var index: UInt64 = 0, at: UInt64 = 0
        while at < size {
            let length = Int(chunkLength(plaintextSize: size, index: index))
            guard try autoreleasepool(invoking: { try handle.read(upToCount: length) == plain(index, length) }) else { return false }
            at += UInt64(length); index += 1
        }
        return try handle.read(upToCount: 1)?.isEmpty ?? true
    }

    /* The object as an upload leaves it: its chunks, and a thumbnail behind them when `content` says so. */
    static func seal(_ content: Content, to url: URL) throws {
        FileManager.default.createFile(atPath: url.path, contents: nil)
        let handle = try FileHandle(forWritingTo: url)
        defer { try? handle.close() }
        for index in 0 ..< (try contentLayout(suite: content.suite, plaintextSize: content.plaintextSize, thumbnailBytes: content.thumbnailBytes)).chunkCount {
            try autoreleasepool {
                let plain = plain(index, Int(chunkLength(plaintextSize: content.plaintextSize, index: index)))
                try handle.write(contentsOf: try chunkEncrypt(content: content, index: index, plaintext: plain))
            }
        }
        if content.thumbnailBytes > 0 { try handle.write(contentsOf: try thumbnailEncrypt(content: content, thumbnail: Data(count: Int(content.thumbnailBytes)))) }
    }

    init(of f: FamilyFixture, family: Bool, chunks: UInt64, at url: URL) throws {
        let workspace = family ? f.workspaceId : f.personal
        let writer = family ? f.creator : f.member
        let key = try randomBytes(length: 32), contentKey = try randomBytes(length: 32), nonce = try randomBytes(length: 16)
        let id = try newId(kind: .node, scopeId: workspace).id
        let bare = try FamilyFixture.node(id: id, in: workspace, parent: family ? f.rootId : f.personalRoot.id, parentKey: family ? f.rootKey : f.personalRootKey,
                                          key: key, kind: .file, name: "Large.raw", writer: writer)
        let versionId = try newId(kind: .version, scopeId: workspace).id
        let objectId = try newId(kind: .object, scopeId: workspace).id
        let suite = HushOSCore.contentSuite()
        let size = chunks * (8 << 20) + 4096
        self.size = size
        let content = Content(workspaceId: workspace, objectId: objectId, suite: suite, key: contentKey, nonce: nonce, plaintextSize: size, thumbnailBytes: 0)
        let layout = try contentLayout(suite: suite, plaintextSize: size, thumbnailBytes: 0)
        try Self.seal(content, to: url)
        let sealed = try versionSeal(ctx: VersionContext(workspaceId: workspace, nodeId: id, versionId: versionId, objectId: objectId),
                                     nodeKey: key, contentKey: contentKey, plaintextSize: size, thumbnailBytes: 0)
        let signature = try versionSign(signingSeed: writer.keys.signingSeed,
                                        statement: VersionStatement(workspaceId: workspace, nodeId: id, versionId: versionId, objectId: objectId, contentSuite: suite),
                                        contentKeyEnvelope: sealed.envelope)
        var version = VersionView(id: versionId, objectId: objectId, contentKeyEnvelope: base64urlEncode(bytes: sealed.envelope), status: "ready", contentSuite: suite,
                                  chunkCount: Int(layout.chunkCount), contentNonce: base64urlEncode(bytes: nonce), plaintextSize: nil,
                                  ciphertextSize: String(layout.ciphertextSize), readyAt: "2026-10-18T10:00:00.000Z")
        version.signer = Signer(id: writer.userId)
        version.signature = base64urlEncode(bytes: signature)
        node = bare.with(version: version)
        object = url
        self.content = (versionId, content)
    }
}

extension LargeFile {
    /* So many pictures in their own drive, each with as large a small picture as there is, all of one stored object. */
    static func pictures(_ count: Int, of f: FamilyFixture, at url: URL) throws -> [NodeView] {
        let (workspace, writer) = (f.personal, f.member)
        let key = try randomBytes(length: 32), contentKey = try randomBytes(length: 32), nonce = try randomBytes(length: 16)
        let objectId = try newId(kind: .object, scopeId: workspace).id
        let suite = HushOSCore.contentSuite()
        let content = Content(workspaceId: workspace, objectId: objectId, suite: suite, key: contentKey, nonce: nonce, plaintextSize: 4096, thumbnailBytes: UInt32(Thumbnails.maxBytes))
        let layout = try contentLayout(suite: suite, plaintextSize: 4096, thumbnailBytes: UInt32(Thumbnails.maxBytes))
        try seal(content, to: url)
        return try (0 ..< count).map { number in
            let id = try newId(kind: .node, scopeId: workspace).id
            let bare = try FamilyFixture.node(id: id, in: workspace, parent: f.personalRoot.id, parentKey: f.personalRootKey, key: key, kind: .file, name: "\(number).jpg", writer: writer)
            let versionId = try newId(kind: .version, scopeId: workspace).id
            let sealed = try versionSeal(ctx: VersionContext(workspaceId: workspace, nodeId: id, versionId: versionId, objectId: objectId),
                                         nodeKey: key, contentKey: contentKey, plaintextSize: 4096, thumbnailBytes: UInt32(Thumbnails.maxBytes))
            let signature = try versionSign(signingSeed: writer.keys.signingSeed,
                                            statement: VersionStatement(workspaceId: workspace, nodeId: id, versionId: versionId, objectId: objectId, contentSuite: suite),
                                            contentKeyEnvelope: sealed.envelope)
            var version = VersionView(id: versionId, objectId: objectId, contentKeyEnvelope: base64urlEncode(bytes: sealed.envelope), status: "ready", contentSuite: suite,
                                      chunkCount: Int(layout.chunkCount), contentNonce: base64urlEncode(bytes: nonce), plaintextSize: nil,
                                      ciphertextSize: String(layout.ciphertextSize), readyAt: "2026-10-18T10:00:00.000Z")
            version.signer = Signer(id: writer.userId)
            version.signature = base64urlEncode(bytes: signature)
            return bare.with(version: version)
        }
    }
}

/* The object store over this Mac's own network, in small pieces with a breath between them, so a chunk takes a while to come. */
final class LoopbackStore: @unchecked Sendable {
    private let listener: NWListener
    private let queue = DispatchQueue(label: "loopback-store")
    private let file: Int32
    private(set) var url = ""
    private let lock = NSLock()
    private var starts: [Int] = []
    private var sentUpTo = 0
    private var hook: (@Sendable (Int) -> Void)?
    private var short = 0

    /* Where each range asked for begins, and the end of the last piece that went out. */
    var asked: [Int] { lock.withLock { starts } }
    var sent: Int { lock.withLock { sentUpTo } }
    /* Called with where each piece begins, before it goes out. */
    func beforePiece(_ hook: (@Sendable (Int) -> Void)?) { lock.withLock { self.hook = hook } }
    /* Every answer so many bytes short of what was asked and saying so of itself; below zero longer, and saying nothing. */
    func answersShort(by bytes: Int) { lock.withLock { short = bytes } }

    init(_ object: URL) async throws {
        file = open(object.path, O_RDONLY)
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        let listener = try NWListener(using: parameters)
        self.listener = listener
        let queue = queue
        listener.newConnectionHandler = { [weak self] connection in
            connection.start(queue: queue)
            Self.head(connection, Data()) { [weak self] head in
                let line = head.split(whereSeparator: \.isNewline).first { $0.lowercased().hasPrefix("range:") }
                let ends = (line?.split(separator: "=").last ?? "").split(separator: "-").compactMap { Int($0) }
                guard let self, ends.count == 2 else { return connection.cancel() }
                let end = self.lock.withLock { self.starts.append(ends[0]); return ends[1] + 1 - self.short }
                let answer = "HTTP/1.1 206 Partial Content\r\n\(end > ends[1] + 1 ? "" : "Content-Length: \(end - ends[0])\r\n")Connection: close\r\n\r\n"
                connection.send(content: Data(answer.utf8), completion: .contentProcessed { _ in self.send(connection, from: ends[0], to: end) })
            }
        }
        let states = AsyncThrowingStream<UInt16, Error> { states in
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
        url = "http://127.0.0.1:\(port)/object"
    }

    deinit { listener.cancel(); close(file) }

    /* The request up to the empty line that ends it, in however many reads it comes. */
    private static func head(_ connection: NWConnection, _ before: Data, _ whole: @escaping @Sendable (String) -> Void) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 16 << 10) { data, _, ended, error in
            let head = before + (data ?? Data())
            if head.range(of: Data("\r\n\r\n".utf8)) != nil { return whole(String(decoding: head, as: UTF8.self)) }
            guard !ended, error == nil, head.count < 64 << 10 else { return connection.cancel() }
            Self.head(connection, head, whole)
        }
    }

    private func send(_ connection: NWConnection, from: Int, to: Int) {
        guard from < to else { return connection.send(content: nil, isComplete: true, completion: .contentProcessed { _ in connection.cancel() }) }
        lock.withLock { hook }?(from)
        var piece = Data(count: min(64 << 10, to - from))
        let read = piece.withUnsafeMutableBytes { pread(file, $0.baseAddress, $0.count, off_t(from)) }
        guard read == piece.count else { return connection.cancel() }
        connection.send(content: piece, completion: .contentProcessed { error in
            guard error == nil else { return }
            self.lock.withLock { self.sentUpTo = from + read }
            self.queue.asyncAfter(deadline: .now() + .milliseconds(1)) { self.send(connection, from: from + read, to: to) }
        })
    }
}

final class LockedSteps: @unchecked Sendable {
    private let lock = NSLock()
    private var values: [Int] = []
    func add(_ value: Int) { lock.withLock { values.append(value) } }
    var all: [Int] { lock.withLock { values } }
}

#if os(macOS)
/* What iOS counts against an extension's limit: the memory this process alone has written. */
enum Footprint {
    static var now: Int {
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size)
        let result = withUnsafeMutablePointer(to: &info) { $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count) } }
        return result == KERN_SUCCESS ? Int(info.phys_footprint) : 0
    }

    /*
     * The highest since it was made, as the kernel keeps count: the figure iOS ends an extension by. A thread that looked every 200
     * microseconds missed up to 2 MB that are there for less.
     */
    struct Peak {
        init() { precondition(resetInterval(getpid()) == 0) }

        func stop() -> Int {
            var usage = rusage_info_v4()
            let result = withUnsafeMutablePointer(to: &usage) { $0.withMemoryRebound(to: rusage_info_t?.self, capacity: 1) { proc_pid_rusage(getpid(), RUSAGE_INFO_V4, $0) } }
            precondition(result == 0)
            return Int(usage.ri_interval_max_phys_footprint)
        }
    }

    /* The system's own, in no header of its SDK. */
    @_silgen_name("proc_reset_footprint_interval") private static func resetInterval(_ process: pid_t) -> Int32
}
#endif
