import CryptoKit
import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * Compress on the iPhone, held to e2e/fixtures/archives/compress.json, the table the web and the core
 * are held to: the plan across the FFI (paths, method by name, times, the zip at its most, refusals in
 * the web's words), and a zip of stored entries byte for byte, made as the run makes it: each file
 * sealed as the store holds it and read through the core's VersionReader, measured, then written into
 * an EntryStream the upload reads a chunk at a time. Then a folder of mixed files read back through
 * the core's own extraction, and a run stopped part-way handing its upload nothing whole.
 */
@Suite(.serialized) struct CompressTests {
    nonisolated(unsafe) static let table: [String: Any] = {
        let data = try! Data(contentsOf: Checkout.file("e2e/fixtures/archives/compress.json"))
        return try! JSONSerialization.jsonObject(with: data) as! [String: Any]
    }()

    static func items(_ value: Any?) -> [CompressItem] {
        (value as! [[String: Any]]).map { item in
            CompressItem(
                parent: (item["parent"] as? NSNumber).map { UInt32(truncating: $0) },
                name: item["name"] as! String,
                folder: item["folder"] as! Bool,
                size: (item["size"] as! NSNumber).uint64Value,
                modifiedMillis: (item["modifiedMillis"] as? NSNumber)?.int64Value,
                offsetSeconds: (item["offsetSeconds"] as! NSNumber).int32Value
            )
        }
    }

    /* A file sealed as an upload stores it, served by `fetch`. */
    final class Sealed: ObjectSource, @unchecked Sendable {
        let object: Data
        init(_ object: Data) { self.object = object }
        func fetch(range: ByteRange, drain: Bool) throws -> Data { object.subdata(in: Int(range.start) ..< Int(range.end) + 1) }
        func drainLater(ranges: [ByteRange]) {}
    }

    static func reader(_ plain: Data, control: RunControl) throws -> VersionReader {
        let size = UInt64(plain.count)
        let content = Content(
            workspaceId: "11111111-1111-4111-8111-111111111111", objectId: "66666666-6666-4666-8666-666666666666",
            suite: 3, key: try randomBytes(length: 32), nonce: try randomBytes(length: 16), plaintextSize: size, thumbnailBytes: 0
        )
        let layout = try contentLayout(suite: 3, plaintextSize: size, thumbnailBytes: 0)
        var object = Data()
        for index in 0 ..< layout.chunkCount {
            let start = Int(min(index * layout.chunkBytes, size))
            let length = Int(chunkLength(plaintextSize: size, index: index))
            object.append(try chunkEncrypt(content: content, index: index, plaintext: plain.subdata(in: start ..< start + length)))
        }
        return try VersionReader(source: Sealed(object), content: content, control: control)
    }

    /* The run's two passes over `contents` (by item), the zip read back from the stream as its upload reads it. */
    static func compose(_ plan: CompressPlan, _ contents: [Data?], keep: UInt64 = Compress.limits.keepBytes,
                        stop: (@Sendable (RunControl) -> Void)? = nil) async throws -> Data {
        let control = RunControl(watchdogMillis: 60_000, clock: nil)
        let composer = ZipComposer(plan: plan, keepBytes: keep)
        defer { composer.closeComposer() }
        for (index, entry) in plan.entries.enumerated() where !entry.folder {
            try composer.measure(index: UInt32(index), reader: try reader(contents[Int(entry.item)]!, control: control), control: control)
        }
        let length = try composer.length()
        let stream = EntryStream(size: length, control: control)
        let writing = Task.detached {
            do {
                for (index, entry) in plan.entries.enumerated() {
                    if index == plan.entries.count - 1 { stop?(control) }
                    let again = composer.needsReading(index: UInt32(index)) ? try reader(contents[Int(entry.item)]!, control: control) : nil
                    try composer.write(index: UInt32(index), reader: again, sink: stream, control: control)
                }
                try composer.finish(sink: stream, control: control)
                stream.finish()
            } catch {
                stream.abandon(error)
            }
        }
        // As the upload reads it: 8 MiB at a time, the last read waiting for the end.
        var out = Data()
        while UInt64(out.count) < length {
            out.append(try await stream.read(at: UInt64(out.count), length: min(8 << 20, length - UInt64(out.count))))
        }
        await writing.value
        return out
    }

    @Test func everySharedPlanMakesTheEntriesTheTableSays() throws {
        for case let plan as [String: Any] in Self.table["plans"] as! [Any] {
            let name = plan["name"] as! String
            let outcome = plan["outcome"] as! String
            let result = Result { try compressPlan(items: Self.items(plan["items"])) }
            guard outcome == "ok" else {
                guard case .failure(ArchiveError.Refused(let code)) = result else { Issue.record("\(name): \(result)"); continue }
                #expect(code == outcome, "\(name)")
                continue
            }
            let made = try result.get()
            let want = plan["entries"] as! [[String: Any]]
            #expect(made.entries.count == want.count, "\(name)")
            for (entry, expected) in zip(made.entries, want) {
                #expect(entry.path == expected["path"] as! String)
                #expect(entry.folder == expected["folder"] as! Bool)
                #expect(entry.stored == expected["stored"] as! Bool, "\(entry.path)")
                #expect(UInt64(entry.dos) == (expected["dos"] as! NSNumber).uint64Value, "\(entry.path)")
                #expect(entry.mtime.map(UInt64.init) == (expected["mtime"] as? NSNumber)?.uint64Value, "\(entry.path)")
            }
            #expect(made.most == (plan["most"] as! NSNumber).uint64Value, "\(name)")
            #expect(made.total == (plan["total"] as! NSNumber).uint64Value, "\(name)")
        }
    }

    @Test func refusalsAndNamesAreTheWebs() {
        #expect(Compress.words("too-many-files") == "These items hold more than 10,000 files, too many to compress here. Download them to make a zip on your computer.")
        #expect(Compress.words("too-large") == "These items come to more than 1 GB, too much to compress here. Download them to make a zip on your computer.")
        #expect(Compress.words("changed") == toolFailedMessage())
        for case let each as [String: Any] in Self.table["names"] as! [Any] {
            #expect(compressZipName(items: each["items"] as! [String], folder: each["folder"] as? String) == each["zip"] as! String)
        }
    }

    @Test func aZipOfStoredEntriesIsTheTablesByteForByteThroughTheStream() async throws {
        for case let each as [String: Any] in Self.table["zips"] as! [Any] {
            let contents = (each["contents"] as! [Any]).map { ($0 as? String).flatMap { Data(base64Encoded: $0) } }
            let plan = try compressPlan(items: Self.items(each["items"]))
            // Kept between the passes, and read again: the same bytes either way.
            for keep in [Compress.limits.keepBytes, 0] {
                let zip = try await Self.compose(plan, contents, keep: keep)
                #expect(zip == Data(base64Encoded: each["base64"] as! String)!)
            }
        }
    }

    @Test func aFolderOfMixedFilesOpensByteForByteInTheCoresOwnExtraction() async throws {
        let text = Data(String(repeating: "HUSHOS-CANARY-ZIP-5b1e9c the same line again\n", count: 4_000).utf8)
        let photo = Data(repeating: 0x61, count: 50_000)
        let items = [
            CompressItem(parent: nil, name: "Mixed", folder: true, size: 0, modifiedMillis: nil, offsetSeconds: 0),
            CompressItem(parent: 0, name: "notes.txt", folder: false, size: UInt64(text.count), modifiedMillis: 1_717_236_000_000, offsetSeconds: 0),
            CompressItem(parent: 0, name: "photo.jpg", folder: false, size: UInt64(photo.count), modifiedMillis: nil, offsetSeconds: 0),
            CompressItem(parent: 0, name: "empty", folder: true, size: 0, modifiedMillis: nil, offsetSeconds: 0),
        ]
        let made = try await Self.compose(try compressPlan(items: items), [nil, text, photo, nil])
        #expect(made.count < text.count + photo.count, "the text was deflated")
        let control = RunControl(watchdogMillis: 60_000, clock: nil)
        let session = try ZipArchiveSession.openLocal(source: ExtractTests.Bytes(made), control: control)
        defer { session.closeArchive() }
        let plan = try session.extractionPlan()
        let paths = ExtractTests.paths(plan)
        #expect(paths.folders == ["Mixed", "Mixed/empty"])
        var files: [String: Data] = [:]
        for (file, path) in zip(plan.files, paths.files) {
            files[path] = try session.extractFile(index: file.index, holdBytes: 1 << 20, control: control)
        }
        #expect(files == ["Mixed/notes.txt": text, "Mixed/photo.jpg": photo])
        // The JPEG stored as it is, by its name: its bytes are in the zip whole.
        #expect(made.range(of: photo) != nil)
        #expect(made.range(of: text) == nil)
    }

    @Test func aRunStoppedPartWayHandsItsUploadNothingWhole() async throws {
        let big = Data((0 ..< (3 << 20)).map { UInt8(truncatingIfNeeded: $0 &* 2_654_435_761 >> 13) })
        let items = [
            CompressItem(parent: nil, name: "a.mov", folder: false, size: UInt64(big.count), modifiedMillis: nil, offsetSeconds: 0),
            CompressItem(parent: nil, name: "b.mov", folder: false, size: UInt64(big.count), modifiedMillis: nil, offsetSeconds: 0),
        ]
        await #expect(throws: (any Error).self) {
            _ = try await Self.compose(try compressPlan(items: items), [big, big], keep: 0, stop: { $0.cancel() })
        }
    }

    static func row(_ id: String, parent: String, changeSeq: Int?, trashed: Bool = false, workspace: String = "ws", version: String = "v") -> NodeView {
        NodeView(id: id, workspaceId: workspace, parentId: parent, kind: "file", keyEpoch: 1, parentKeyEpoch: 1, keyEnvelope: "",
                 metadataVersion: 1, metadataEnvelope: "",
                 currentVersion: VersionView(id: version, objectId: "o", contentKeyEnvelope: "", status: "ready", contentSuite: 3, chunkCount: 1,
                                             contentNonce: "", plaintextSize: "4", ciphertextSize: nil, readyAt: nil),
                 trashedAt: trashed ? "2026-12-01T00:00:00Z" : nil, changeSeq: changeSeq, createdAt: nil, updatedAt: nil)
    }

    static func held(_ node: NodeView) -> Opened {
        Opened(node: node, metadata: NodeMetadata(name: "a.txt", mime: nil, size: 4, modified: nil, attributes: [:]), nodeKey: nil)
    }

    @Test func aListedRowGoesInOnlyAsTheVaultHoldsItInThisFolder() throws {
        let folder = Self.held(Self.row("f", parent: "top", changeSeq: 1))
        let listed = Self.row("a", parent: "f", changeSeq: 5)
        // Held as listed: in.
        #expect(try Compress.member(listed: listed, held: Self.held(listed), in: folder)?.id == "a")
        // Trashed in the listing, or held trashed since: out.
        #expect(try Compress.member(listed: Self.row("a", parent: "f", changeSeq: 5, trashed: true), held: Self.held(listed), in: folder) == nil)
        #expect(try Compress.member(listed: listed, held: Self.held(Self.row("a", parent: "f", changeSeq: 6, trashed: true)), in: folder) == nil)
        // Held newer and moved to another folder since: out, as the folder shows it.
        #expect(try Compress.member(listed: listed, held: Self.held(Self.row("a", parent: "elsewhere", changeSeq: 7)), in: folder) == nil)
        // Held newer, still here: the newer row.
        #expect(try Compress.member(listed: listed, held: Self.held(Self.row("a", parent: "f", changeSeq: 7)), in: folder)?.node.changeSeq == 7)
        // Not opened, or only an older row held (the listed one didn't open): refused, never an older version or a gap.
        #expect(throws: CompressRefused.self) { try Compress.member(listed: listed, held: nil, in: folder) }
        #expect(throws: CompressRefused.self) { try Compress.member(listed: listed, held: Self.held(Self.row("a", parent: "f", changeSeq: 3)), in: folder) }
    }

    /*
     * The listing's own word binds a row to the folder: one it files under another folder or drive is refused however
     * the vault holds it; and a held row tied with the listed one on every ordering counter must be that row.
     */
    @Test func aRowListedOutsideTheFolderOrTiedButDifferentIsRefused() throws {
        let folder = Self.held(Self.row("f", parent: "top", changeSeq: 1))
        // Held exactly as listed, but listed under another folder, or in another drive: refused, not archived.
        let elsewhere = Self.row("a", parent: "elsewhere", changeSeq: 5)
        #expect(throws: CompressRefused(Compress.listingMismatch)) { try Compress.member(listed: elsewhere, held: Self.held(elsewhere), in: folder) }
        let otherDrive = Self.row("a", parent: "f", changeSeq: 5, workspace: "another-ws")
        #expect(throws: CompressRefused(Compress.listingMismatch)) { try Compress.member(listed: otherDrive, held: Self.held(otherDrive), in: folder) }
        // A received share's rows carry no change order: a restored version ties on key epoch and metadata version. The
        // listed row didn't open, so the vault still holds the other version: refused, never archived as that one.
        let listed = Self.row("a", parent: "f", changeSeq: nil)
        let before = Self.row("a", parent: "f", changeSeq: nil, version: "v-old")
        #expect(throws: CompressRefused.self) { try Compress.member(listed: listed, held: Self.held(before), in: folder) }
        #expect(try Compress.member(listed: listed, held: Self.held(listed), in: folder)?.id == "a")
    }

    @Test func aStoppedRunSaysTheUploadsOwnRefusal() {
        let stopped = SaveRunStopped(reason: .failed, message: "Nothing was saved.", cleanup: .deleted)
        let noRoom = SaveRefused(reason: .noRoom, message: "Your storage is full.", needed: 10, free: 1)
        // The composer saw only its stream fail: ToolRuns calls that ToolFailed.
        let said = Compress.said(ToolFailed(), session: nil, upload: noRoom, core: nil, stopped: stopped, cancelled: false)
        #expect((said as? SaveRefused) == noRoom)
        // A person's Stop says the clean-up, whatever the upload said.
        #expect((Compress.said(ToolCancelled(), session: nil, upload: noRoom, core: nil, stopped: stopped, cancelled: true) as? SaveRunStopped) == stopped)
        // An upload that only failed reading the abandoned stream says nothing of its own: the core's refusal does.
        let words = Compress.said(ToolFailed(), session: nil, upload: EntryStreamFailure.short, core: "too-large", stopped: stopped, cancelled: false)
        #expect((words as? CompressRefused)?.message == Compress.words("too-large"))
    }
}

extension OnFakeDrive {
    /*
     * Compress's walk against a Drive server: every page of a folder bound to it (a forged row or a listing of another
     * folder refused before anything goes into a zip), a file whose bytes the store lost refused by its name, and a
     * closed sheet stopping the walk between pages.
     */
    @Suite struct CompressWalkTests {
        func readyVault(_ server: FakeDrive) async throws -> Vault {
            FakeDrive.current = server
            let vault = Vault(api: DriveAPI(session: server.session, configuration: FakeDrive.configuration), session: server.session)
            await vault.adopt(workspace: WorkspaceView(workspaceId: server.workspace, changeSeq: nil, grant: nil, root: server.nodes[server.root]),
                              key: server.workspaceKey)
            await vault.adopt(identity: server.identity)
            await vault.adopt(signers: try server.ownerTrusts())
            // What Files had opened: the top folder, A and B, and G inside B.
            _ = try await vault.listChildren(of: server.root)
            _ = try await vault.listChildren(of: server.b)
            return vault
        }

        static func json(_ value: some Encodable) throws -> Any { try JSONSerialization.jsonObject(with: JSONEncoder().encode(value)) }

        /* A's listing as the test serves it: pages of `rows`, the folder named `folder`, every page asked for counted. */
        final class Served: @unchecked Sendable {
            var pages = 0
        }

        static func serve(_ server: FakeDrive, folder: NodeView, rows: @escaping @Sendable (Int) throws -> [Any], last: Int = 1) -> Served {
            let served = Served()
            server.intercept = { method, parts, _ in
                guard method == "GET", parts.count == 5, parts[2] == "nodes", parts[3] == server.a, parts[4] == "children" else { return nil }
                served.pages += 1
                let page = served.pages
                return (200, ["folder": try json(folder), "ancestors": [try json(server.nodes[server.root]!)],
                              "children": try rows(page), "nextCursor": page < last ? "\(page + 1)" as Any : NSNull()])
            }
            return served
        }

        @Test func aRowOfAnotherFolderListedInThisOneIsRefusedNotArchived() async throws {
            let server = try FakeDrive()
            let vault = try await readyVault(server)
            let a = try #require(await vault.item(server.a))
            // G is B's, and opens here (B's key is held): a listing of A that slips it in.
            nonisolated(unsafe) let f = try Self.json(server.nodes[server.f]!)
            nonisolated(unsafe) let g = try Self.json(server.nodes[server.g]!)
            _ = Self.serve(server, folder: server.nodes[server.a]!, rows: { _ in [f, g] })
            await #expect(throws: CompressRefused(Compress.listingMismatch)) { _ = try await Compress.walk(vault: vault, items: [a]) }
            // Nor does a listing that answers for B when A was asked for, though it names no row at all.
            _ = Self.serve(server, folder: server.nodes[server.b]!, rows: { _ in [] })
            await #expect(throws: CompressRefused(Compress.listingMismatch)) { _ = try await Compress.walk(vault: vault, items: [a]) }
            // A's own listing walks.
            server.intercept = nil
            let walked = try await Compress.walk(vault: vault, items: [a])
            #expect(walked.plan.entries.map(\.path) == ["A", "A/f.txt"])
        }

        @Test func aFileWhoseBytesTheStoreLostIsRefusedByItsName() async throws {
            let server = try FakeDrive()
            let vault = try await readyVault(server)
            let a = try #require(await vault.item(server.a))
            // F as the server lists it once its bytes are gone from the store.
            var lost = try #require(try Self.json(server.nodes[server.f]!) as? [String: Any])
            var version = try #require(lost["currentVersion"] as? [String: Any])
            version["objectStatus"] = "missing"
            lost["currentVersion"] = version
            nonisolated(unsafe) let served: Any = lost
            _ = Self.serve(server, folder: server.nodes[server.a]!, rows: { _ in [served] })
            await #expect(throws: CompressRefused(Compress.unreadable("f.txt"))) { _ = try await Compress.walk(vault: vault, items: [a]) }
        }

        @Test func aClosedSheetStopsTheWalkBetweenPagesOfOneFolder() async throws {
            let server = try FakeDrive()
            let vault = try await readyVault(server)
            let a = try #require(await vault.item(server.a))
            let f = server.nodes[server.f]!
            let served = Self.serve(server, folder: server.nodes[server.a]!, rows: { _ in [try Self.json(f)] }, last: 3)
            // The sheet closes while the first page is on its way.
            await vault.listingPage { withUnsafeCurrentTask { $0?.cancel() } }
            defer { Task { await vault.listingPage(nil) } }
            // The walk in a task of its own, as the sheet runs it: the hook cancels that task alone.
            let walking = Task { try await Compress.walk(vault: vault, items: [a]) }
            await #expect(throws: CancellationError.self) { _ = try await walking.value }
            #expect(served.pages == 1)
        }
    }
}
