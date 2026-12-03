import CryptoKit
import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * Extraction on the iPhone, held to e2e/fixtures/archives/extract.json, the table the web and the
 * core are held to: every fixture through the core's session as the phone's run reads it (the plan
 * across the FFI, the password, each file whole), the same folders, files and bytes by SHA-256, the
 * same entries left out, or the same refusal in the web's words. Then the run's own rules: the depth
 * under the destination, a wait on the save path that the watchdog doesn't take for a stall, and the
 * words of what was left out.
 */
@Suite(.serialized) struct ExtractTests {
    static let fixtures = Checkout.file("e2e/fixtures/archives")

    final class Bytes: LocalSource, @unchecked Sendable {
        let bytes: Data
        init(_ bytes: Data) { self.bytes = bytes }
        func size() -> UInt64 { UInt64(bytes.count) }
        func readAt(offset: UInt64, length: UInt64) throws -> Data {
            bytes.subdata(in: Int(offset) ..< Int(min(offset + length, UInt64(bytes.count))))
        }
    }

    struct Made { let plan: ExtractPlan; let files: [String: String] }

    /* Each folder's and file's path inside the new folder. */
    static func paths(_ plan: ExtractPlan) -> (folders: [String], files: [String]) {
        var paths = [""]
        for folder in plan.folders { paths.append(folder.parent == 0 ? folder.name : "\(paths[Int(folder.parent)])/\(folder.name)") }
        let files = plan.files.map { $0.folder == 0 ? $0.name : "\(paths[Int($0.folder)])/\($0.name)" }
        return (Array(paths.dropFirst()), files)
    }

    /* The run's steps over a fixture: the plan, the password, each file; or the code it stops with. */
    static func extract(_ name: String, password: String?) throws -> Result<Made, ExtractRefusedCode> {
        let control = RunControl(watchdogMillis: 60_000, clock: nil)
        let session: ZipArchiveSession
        do {
            session = try ZipArchiveSession.openLocal(source: Bytes(try Data(contentsOf: fixtures.appendingPathComponent(name))), control: control)
        } catch ArchiveError.Refused(let code) { return .failure(ExtractRefusedCode(code: code)) }
        defer { session.closeArchive() }
        do {
            let plan = try session.extractionPlan()
            if plan.locked {
                guard let password else { return .failure(ExtractRefusedCode(code: "password")) }
                guard try session.unlock(password: password, index: plan.lockedIndex, control: control) else { return .failure(ExtractRefusedCode(code: "wrong-password")) }
            }
            var files: [String: String] = [:]
            for (file, path) in zip(plan.files, paths(plan).files) {
                let bytes = try session.extractFile(index: file.index, holdBytes: Extract.limits.holdBytes, control: control)
                files[path] = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
            }
            return .success(Made(plan: plan, files: files))
        } catch ArchiveError.Refused(let code) {
            return .failure(ExtractRefusedCode(code: code))
        }
    }

    struct ExtractRefusedCode: Error, Equatable { let code: String }

    struct Table: Decodable {
        struct File: Decodable { let path: String; let sha256: String }
        struct Case: Decodable {
            let outcome: String
            let password: Bool?
            let folders: [String]?
            let files: [File]?
            let left: [[String]]?
            let mac: UInt32?
            let depth: UInt32?
            let withoutPassword: String?
            let wrongPassword: String?
        }
        let password: String
        let fixtures: [String: Case]
    }

    @Test func everyCommittedFixtureExtractsAsTheSharedTableSays() throws {
        let table = try JSONDecoder().decode(Table.self, from: Data(contentsOf: Self.fixtures.appendingPathComponent("extract.json")))
        var checked = 0
        for (name, expected) in table.fixtures.sorted(by: { $0.key < $1.key }) {
            // The large ones are written by the web's and the core's suites; this suite reads what is committed.
            guard FileManager.default.fileExists(atPath: Self.fixtures.appendingPathComponent(name).path) else { continue }
            checked += 1
            let result = try Self.extract(name, password: expected.password == true ? table.password : nil)
            switch result {
            case .failure(let refused):
                #expect(refused.code == expected.outcome, "\(name)")
                // Said in the web's words: a damaged entry the archive's sentence, the caps their own.
                #expect(!Extract.words(refused.code).isEmpty)
            case .success(let made):
                #expect(expected.outcome == "ok", "\(name)")
                let paths = Self.paths(made.plan)
                #expect(paths.folders == expected.folders, "\(name)")
                #expect(made.files == Dictionary(uniqueKeysWithValues: (expected.files ?? []).map { ($0.path, $0.sha256) }), "\(name)")
                #expect(made.plan.left.map { [$0.path, $0.reason] } == expected.left, "\(name)")
                #expect(made.plan.mac == expected.mac && made.plan.depth == expected.depth, "\(name)")
                if let without = expected.withoutPassword {
                    if case .failure(let refused) = try Self.extract(name, password: nil) {
                        #expect(refused.code == without, "\(name)")
                    } else {
                        Issue.record("\(name) opened without its password")
                    }
                }
                if let wrong = expected.wrongPassword {
                    if case .failure(let refused) = try Self.extract(name, password: "not the password") {
                        #expect(refused.code == wrong, "\(name)")
                    } else {
                        Issue.record("\(name) opened with a wrong password")
                    }
                }
            }
        }
        #expect(checked >= 25)
    }

    @Test func aCodeTheWebPutsIntoWordsIsSaidTheSame() {
        #expect(Extract.words("crc") == "This archive is damaged, or isn’t something HushOS can read.")
        #expect(Extract.words("size") == Extract.words("crc"))
        #expect(Extract.words("empty") == "Nothing in this archive can be extracted.")
        #expect(Extract.words("ratio") == "An item in this archive expands far more than ordinary files do, which is how some zip bombs work. HushOS won’t extract it.")
        #expect(Extract.words("too-many-folders").hasPrefix("This archive makes more than 10,000 folders"))
    }

    @Test func theNewFolderIsNamedAfterTheArchive() {
        #expect(Extract.folderName(for: "Photos.zip") == "Photos")
        #expect(Extract.folderName(for: "site.tar.gz") == "site")
        #expect(Extract.folderName(for: "README.ZIP") == "README")
        // Nothing left of the name, or only a name no folder can have: it keeps its own.
        #expect(Extract.folderName(for: ".zip") == ".zip")
        #expect(Extract.folderName(for: "..zip") == "..zip")
        #expect(Extract.folderName(for: "...zip") == "...zip")
        #expect(Extract.folderName(for: "....zip") == "...")
    }

    @Test func whatWasLeftOutIsNamedUpToThreeWithWhy() {
        let left = [
            ExtractLeft(path: "link", reason: "link"),
            ExtractLeft(path: "../evil.txt", reason: "unsafe-path"),
            ExtractLeft(path: "fifo", reason: "special"),
            ExtractLeft(path: "deep", reason: "too-deep"),
        ]
        #expect(Extract.leftWords(Array(left.prefix(2))) == "Left out: “link” (a link) and “../evil.txt” (outside the folder).")
        #expect(Extract.leftWords(left) == "Left out: “link” (a link), “../evil.txt” (outside the folder), “fifo” (a special file) and 1 more.")
        #expect(Extract.leftWords([]) == "")
    }

    @Test func drivesHeightBoundHoldsTheNewFolderAndTheArchive() {
        #expect(Extract.fits(destinationDepth: 31, depth: 32))
        #expect(!Extract.fits(destinationDepth: 32, depth: 32))
        #expect(Extract.fits(destinationDepth: 0, depth: 32))
    }

    @Test func whatThePhoneHoldsWholeFollowsItsMemory() {
        #expect(extractLimits(memoryBytes: 2 << 30).holdBytes == 128 << 20)
        #expect(extractLimits(memoryBytes: 8 << 30).holdBytes == 256 << 20)
        #expect(Extract.limits.holdBytes <= 256 << 20 && Extract.limits.holdBytes >= 64 << 20)
    }

    /* The session over a committed fixture, and its plan. */
    static func opened(_ name: String) throws -> (ZipArchiveSession, ExtractPlan, RunControl) {
        let control = RunControl(watchdogMillis: 60_000, clock: nil)
        let session = try ZipArchiveSession.openLocal(source: Bytes(try Data(contentsOf: fixtures.appendingPathComponent(name))), control: control)
        return (session, try session.extractionPlan(), control)
    }

    /* `file` streamed through an EntryStream of `capacity`, its upload's reads on a task of their own, as Vault's are. */
    static func streamed(_ session: ZipArchiveSession, _ file: ExtractFile, control: RunControl, capacity: Int = 7)
        async -> (produced: Error?, read: Data, refused: Error?) {
        let stream = EntryStream(size: file.size, capacity: capacity, control: control)
        let reading = Task { () -> (Data, Error?) in
            var read = Data()
            do {
                // Pieces of 5: never the core's pieces, never the stream's capacity.
                while UInt64(read.count) < stream.size {
                    let at = UInt64(read.count)
                    read.append(try await stream.read(at: at, length: min(5, stream.size - at)))
                }
                return (read, nil)
            } catch {
                return (read, error)
            }
        }
        // On a thread of its own, as the run's is: the core blocks it while the stream is full.
        let produced = await withCheckedContinuation { (done: CheckedContinuation<Error?, Never>) in
            Thread {
                do {
                    try session.extractFileTo(index: file.index, sink: stream, control: control)
                    stream.finish()
                    done.resume(returning: nil)
                } catch {
                    stream.abandon(error)
                    done.resume(returning: error)
                }
            }.start()
        }
        let (read, refused) = await reading.value
        return (produced, read, refused)
    }

    @Test func aFileTooLargeToHoldStreamsIntoItsUploadByteForByte() async throws {
        let (session, plan, control) = try Self.opened("extract-tree.zip")
        defer { session.closeArchive() }
        for file in plan.files {
            let whole = try session.extractFile(index: file.index, holdBytes: file.size, control: control)
            let (produced, read, refused) = await Self.streamed(session, file, control: control)
            #expect(produced == nil && refused == nil, "\(file.name)")
            #expect(read == whole, "\(file.name)")
        }
    }

    @Test func aStreamedEntryThatIsDamagedOrLiesAboutItsSizeNeverReachesItsUploadWhole() async throws {
        // A late CRC, a size declared short of the stream, and a stream that ends short of its size.
        for (name, code) in [("extract-late-crc.zip", "crc"), ("declares-1k.zip", "size"), ("short.zip", "short")] {
            let (session, plan, control) = try Self.opened(name)
            defer { session.closeArchive() }
            var refusedOne = false
            for file in plan.files where file.size > 0 {
                let (produced, read, refused) = await Self.streamed(session, file, control: control)
                guard case ArchiveError.Refused(let said)? = produced else { continue }
                refusedOne = true
                #expect(said == code, "\(name)")
                // The upload's last read failed: it never had the declared bytes to complete with.
                #expect(refused != nil, "\(name)")
                #expect(UInt64(read.count) < file.size, "\(name)")
            }
            #expect(refusedOne, "\(name)")
        }
    }

    @Test func aStreamLetsGoOfEachPieceOnceReadSoWhatItHoldsStaysBounded() async throws {
        let mib = 1 << 20
        // Three pieces written, a piece and a half read: the first is let go of, the second kept whole.
        let small = EntryStream(size: UInt64(3 * mib), capacity: 3 * mib)
        for n in 0 ..< 3 { try small.write(chunk: Data(repeating: UInt8(n), count: mib)) }
        _ = try await small.read(at: 0, length: UInt64(mib + mib / 2))
        #expect(small.retained == 2 * mib)
        // 600 MiB through an 8 MiB stream, read a chunk at a time: never more than the stream and one piece held.
        let size = UInt64(600 * mib)
        let stream = EntryStream(size: size, capacity: 8 << 20)
        Thread {
            for n in 0 ..< 600 { try? stream.write(chunk: Data(repeating: UInt8(n & 0xff), count: mib)) }
            stream.finish()
        }.start()
        var at: UInt64 = 0
        var peak = 0
        while at < size {
            let chunk = try await stream.read(at: at, length: min(8 << 20, size - at))
            #expect(chunk.first == UInt8((Int(at) / mib) & 0xff) && chunk.last == UInt8(((Int(at) + chunk.count - 1) / mib) & 0xff))
            at += UInt64(chunk.count)
            peak = max(peak, stream.retained)
        }
        #expect(peak <= (8 << 20) + mib)
        #expect(stream.retained == 0)
    }

    @Test func aStreamTakesNoByteMoreThanItsSizeAndNoFewer() async throws {
        let long = EntryStream(size: 4)
        #expect(throws: (any Error).self) { try long.write(chunk: Data([1, 2, 3, 4, 5])) }
        let short = EntryStream(size: 4)
        try short.write(chunk: Data([1, 2, 3]))
        short.finish()
        await #expect(throws: EntryStreamFailure.short) { _ = try await short.read(at: 0, length: 3) }
        // Read in order only: a read from its start again is refused.
        let once = EntryStream(size: 4)
        try once.write(chunk: Data([1, 2, 3, 4]))
        once.finish()
        _ = try await once.read(at: 0, length: 2)
        await #expect(throws: EntryStreamFailure.again) { _ = try await once.read(at: 0, length: 2) }
    }

    final class Run: Sendable {}

    @Test func aSaveRunThatStartsAfterAStopIsRefusedSoItCancelsItselfBeforeItsFirstWrite() {
        // Stopped while the run was still starting: its late registration is refused.
        let late = Extract.LateHolder<Run>()
        #expect(late.stop() == nil)
        #expect(!late.set(Run()))
        #expect(late.run == nil)
        // Registered first: the stop hands it to the clean-up.
        let early = Extract.LateHolder<Run>()
        let run = Run()
        #expect(early.set(run))
        #expect(early.stop() === run)
    }

    @Test func atMostFourUploadsAtOnceAndAWaitForOneEndsWithTheRun() async throws {
        let saving = Extract.Saving()
        let control = RunControl(watchdogMillis: 60_000, clock: nil)
        for _ in 0 ..< Extract.Saving.uploadsAtOnce { try saving.slot(control) }
        // The fifth waits until an upload ends.
        let fifth = Task.detached { try saving.slot(control); return true }
        try await Task.sleep(for: .milliseconds(300))
        saving.freeSlot()
        #expect(try await fifth.value)
        // A wait while every slot is taken ends, failing, when the run does.
        let sixth = Task.detached { () -> Bool in
            do { try saving.slot(control); return true } catch { return false }
        }
        try await Task.sleep(for: .milliseconds(200))
        control.cancel()
        #expect(await sixth.value == false)
    }

    @Test(.timeLimit(.minutes(10))) func aWaitOnTheSavePathIsNoStallAndEndsWithTheRun() async throws {
        // Runs of their own: never behind another suite's.
        let runs = ToolRuns()
        // Folders taking three seconds under a watchdog of two: the run goes on.
        let waited = try await runs.run("Extracting", watchdog: .seconds(2), poll: .milliseconds(200)) { control in
            try Extract.waiting(control) { try await Task.sleep(for: .seconds(3)) }
            return true
        }
        #expect(waited)
        // Cancelled while it waits: the run ends, and the wait with it, its step cancelled rather than waited out.
        // No step here is timed: a full run wakes a sleeping test seconds late.
        let step = Log()
        let (begun, begin) = AsyncStream.makeStream(of: Void.self)
        let (returned, leave) = AsyncStream.makeStream(of: Void.self)
        let task = Task {
            // A run that ends before its step begins ends the wait for it too.
            defer { begin.finish() }
            return try await runs.run("Extracting", watchdog: .seconds(30)) { control in
                defer { leave.finish() }
                try Extract.waiting(control) {
                    begin.yield()
                    do { try await Task.sleep(for: .seconds(60)) } catch { step.add("cancelled"); throw error }
                    step.add("slept on")
                }
                return true
            }
        }
        guard await begun.first(where: { _ in true }) != nil else {
            // Its error is the test's: no step to cancel, and perhaps no thread to wait for.
            _ = try await task.value
            Issue.record("the run ended before its step began")
            return
        }
        task.cancel()
        await #expect(throws: ToolCancelled.self) { try await task.value }
        // The run's thread has returned, so the next run can start.
        for await _ in returned {}
        #expect(step.items == ["cancelled"])
    }
}
