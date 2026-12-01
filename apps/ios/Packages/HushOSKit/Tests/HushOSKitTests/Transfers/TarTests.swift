import CryptoKit
import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * tar and tar.gz on the iPhone (docs/file-tools-design.md, feature (g)), held to
 * e2e/fixtures/archives/tar/tar.json, the table the web and the core are held to: which files
 * open as an archive, every fixture listed through the core's session as the viewer opens it (the
 * same entries, the same bytes by SHA-256, or the same refusal in the web's words), every fixture
 * extracted as the run reads it, and a tar.gz's file streamed into an upload byte for byte.
 */
@Suite(.serialized) struct TarTests {
    static let fixtures = Checkout.file("e2e/fixtures/archives/tar")

    struct Table: Decodable {
        struct Item: Decodable { let path: String; let kind: String; let size: UInt64?; let sha256: String? }
        struct File: Decodable { let path: String; let sha256: String }
        struct Left: Decodable { let path: String; let reason: String }
        struct Extract: Decodable {
            let outcome: String
            let folders: [String]?
            let files: [File]?
            let left: [Left]?
            let mac: UInt32?
            let depth: UInt32?
        }
        struct Case: Decodable {
            let list: [Item]?
            let hidden: UInt32
            let extract: Extract
            var refused: String? { nil }
        }
        let fixtures: [String: Case]
    }

    /* The table, and each refused list's code (`list` is then `{ "refused": code }`, not an array). */
    static let table: (Table, [String: String]) = {
        let data = try! Data(contentsOf: fixtures.appendingPathComponent("tar.json"))
        let raw = try! JSONSerialization.jsonObject(with: data) as! [String: Any]
        var refused: [String: String] = [:]
        var cleaned = raw
        var cases = raw["fixtures"] as! [String: [String: Any]]
        for (name, item) in cases {
            if let list = item["list"] as? [String: Any] {
                refused[name] = list["refused"] as? String
                var copy = item
                copy["list"] = nil
                cases[name] = copy
            }
        }
        cleaned["fixtures"] = cases
        let table = try! JSONDecoder().decode(Table.self, from: try! JSONSerialization.data(withJSONObject: cleaned))
        return (table, refused)
    }()

    static func bytes(_ name: String) throws -> Data { try Data(contentsOf: fixtures.appendingPathComponent(name)) }
    static func sha(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }

    @Test func aTarOrTarGzOpensAsAnArchiveByItsName() {
        for name in ["site.tar", "site.TAR.GZ", "backup.tgz"] {
            #expect(ArchiveEntries.handles(name: name, mime: nil), "\(name)")
            #expect(ArchiveEntries.isTar(name: name, mime: nil), "\(name)")
        }
        #expect(ArchiveEntries.isTar(name: "download", mime: "application/x-tar"))
        #expect(!ArchiveEntries.isTar(name: "Photos.zip", mime: nil))
        // A gzip that isn't a tar, and the compressions this milestone doesn't open.
        for name in ["notes.txt.gz", "site.tar.bz2", "site.tar.xz", "site.tar.zst"] {
            #expect(!ArchiveEntries.handles(name: name, mime: nil), "\(name)")
        }
        #expect(Extract.folderName(for: "site.tar.gz") == "site")
    }

    @Test func everyFixtureListsAsTarJsonSays() async throws {
        let (table, refused) = Self.table
        for (name, expected) in table.fixtures {
            let local = ExtractTests.Bytes(try Self.bytes(name))
            let archive: OpenArchive
            do {
                archive = try await OpenArchive.open(local: local, tar: true, watchdog: .seconds(60), registered: false)
            } catch let failure as ArchiveFailure {
                #expect(failure.code == refused[name], "\(name)")
                #expect(failure.message == ArchiveWords.refusals[refused[name] ?? ""], "\(name)")
                continue
            }
            defer { archive.close() }
            let list = try #require(expected.list, "\(name) should be refused")
            #expect(refused[name] == nil)
            let entries = archive.entries
            #expect(entries.map(\.path) == list.map(\.path), "\(name)")
            #expect(archive.hidden == expected.hidden, "\(name)")
            for (entry, item) in zip(entries, list) {
                #expect(entry.link == (item.kind == "link"), "\(name): \(item.path)")
                #expect(entry.directory == (item.kind == "directory"), "\(name): \(item.path)")
                #expect((entry.support == "method") == (item.kind == "unsupported"), "\(name): \(item.path)")
                // A tar.gz's entries have no range of their own.
                if name.hasSuffix(".gz") { #expect(!entry.stored, "\(name): \(item.path)") }
                guard item.kind == "file", let want = item.sha256, !entry.nested else { continue }
                let bytes = try await archive.preview(entry, limit: 64 << 20)
                #expect(Self.sha(bytes) == want, "\(name): \(item.path)")
            }
        }
    }

    @Test func everyFixtureExtractsAsTarJsonSays() throws {
        let (table, _) = Self.table
        for (name, expected) in table.fixtures {
            let control = RunControl(watchdogMillis: 60_000, clock: nil)
            let outcome: String
            var files: [String: String] = [:]
            var plan: ExtractPlan?
            do {
                let session = try ZipArchiveSession.openLocalTar(source: ExtractTests.Bytes(try Self.bytes(name)), control: control)
                defer { session.closeArchive() }
                let made = try session.extractionPlan()
                for (file, path) in zip(made.files, ExtractTests.paths(made).files) {
                    files[path] = Self.sha(try session.extractFile(index: file.index, holdBytes: Extract.limits.holdBytes, control: control))
                }
                plan = made
                outcome = "ok"
            } catch ArchiveError.Refused(let code) {
                outcome = code
            }
            #expect(outcome == expected.extract.outcome, "\(name)")
            guard let plan, outcome == "ok" else { continue }
            #expect(ExtractTests.paths(plan).folders == expected.extract.folders, "\(name)")
            #expect(files == Dictionary(uniqueKeysWithValues: (expected.extract.files ?? []).map { ($0.path, $0.sha256) }), "\(name)")
            #expect(plan.left.map { [$0.path, $0.reason] } == (expected.extract.left ?? []).map { [$0.path, $0.reason] }, "\(name)")
            #expect(plan.mac == expected.extract.mac && plan.depth == expected.extract.depth, "\(name)")
        }
    }

    @Test func aTarGzFileStreamsIntoItsUploadByteForByte() async throws {
        let control = RunControl(watchdogMillis: 60_000, clock: nil)
        let session = try ZipArchiveSession.openLocalTar(source: ExtractTests.Bytes(try Self.bytes("multi.tar.gz")), control: control)
        defer { session.closeArchive() }
        let plan = try session.extractionPlan()
        for file in plan.files {
            let whole = try session.extractFile(index: file.index, holdBytes: file.size, control: control)
            let (produced, read, refused) = await ExtractTests.streamed(session, file, control: control)
            #expect(produced == nil && refused == nil, "\(file.name)")
            #expect(read == whole, "\(file.name)")
        }
    }

    /*
     * The reader and the large-file card are judged on the row whose bytes are read (after a
     * family's refresh, the current one): a zip another member replaced with a tar past 512 MiB
     * waits for the person, a tar known only by its type opens as one, and a zip is never held.
     */
    @Test func theRowReadChoosesTheReaderAndTheCard() throws {
        func row(_ name: String, mime: String? = nil, size: UInt64) -> Opened {
            let base = opened("n", version: "v", name: name)
            var out = Opened(node: base.node, metadata: NodeMetadata(name: name, mime: mime, size: nil, modified: nil, attributes: [:]), nodeKey: nil)
            out.contentSize = size
            return out
        }
        let big: UInt64 = 600 << 20
        #expect(try OpenArchive.reader(for: row("photos.zip", size: 1 << 20), allowLarge: false) == false)
        #expect(throws: ArchiveListConfirm(size: big)) { try OpenArchive.reader(for: row("photos.tar", size: big), allowLarge: false) }
        #expect(try OpenArchive.reader(for: row("photos.tar", size: big), allowLarge: true) == true)
        #expect(try OpenArchive.reader(for: row("download", mime: "application/x-tar", size: 1 << 20), allowLarge: false) == true)
        #expect(try OpenArchive.reader(for: row("photos.zip", size: big), allowLarge: false) == false)
        #expect(try OpenArchive.reader(for: row("photos.tar", size: ArchiveWords.tarCardBytes), allowLarge: false) == true)
    }
}
