import Foundation
import Testing
@testable import HushOSKit

/* The small picture of a file saved from Files: never worth the save. */
@Suite struct PreviewsAtSaveTests {
    private let folder = FileManager.default.temporaryDirectory.appendingPathComponent("begun-\(UUID().uuidString)", isDirectory: true)
    private let file = URL(fileURLWithPath: "/nowhere")
    private let picture = Data("picture".utf8)

    private func marks() -> [String] { (try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? [] }

    #if os(macOS)
    /*
     * iOS ends the extension while it makes the picture, and asks for the same save again. Fails if the picture is made again:
     * it would end the extension again, each time, and the file would never be saved.
     */
    @Test func aPictureTheProcessWasEndedOverIsNotTriedAgain() async {
        let path = folder.path
        await #expect(processExitsWith: .signal(SIGKILL)) { [path = path as String] in
            let maker = PreviewsAtSave(folder: URL(fileURLWithPath: path)) { _, _, _ in
                kill(getpid(), SIGKILL)
                // It takes the process a moment to go.
                while true { sleep(1) }
            }
            _ = await maker.make(for: URL(fileURLWithPath: "/nowhere"), name: "a.jpg", mime: nil, item: "one", writes: { $0(); return true })
        }
        defer { try? FileManager.default.removeItem(at: folder) }
        let asked = LockedSteps(), picture = picture
        let maker = PreviewsAtSave(folder: folder) { _, _, _ in asked.add(1); return picture }
        #expect(await maker.make(for: file, name: "a.jpg", mime: nil, item: "one", writes: { $0(); return true }) == nil)
        // The network dropped that save, and it comes a third time.
        #expect(await maker.make(for: file, name: "a.jpg", mime: nil, item: "one", writes: { $0(); return true }) == nil)
        #expect(asked.all.isEmpty)
        // Another file has its picture, and so has this one once it was saved and changes again.
        #expect(await maker.make(for: file, name: "b.jpg", mime: nil, item: "two", writes: { $0(); return true }) == picture)
        maker.saved("one")
        #expect(await maker.make(for: file, name: "a.jpg", mime: nil, item: "one", writes: { $0(); return true }) == picture)
    }
    #endif

    /* Fails if a mark stays after a picture, after none, or after a cancelled save, or says anything of the file. */
    @Test(.timeLimit(.minutes(1))) func theMarkIsThereOnlyMeanwhileAndNamesNothing() async throws {
        defer { try? FileManager.default.removeItem(at: folder) }
        let seen = LockedNames(), folder = folder, picture = picture
        let (began, begin) = AsyncStream.makeStream(of: Void.self)
        let maker = PreviewsAtSave(folder: folder) { _, name, _ in
            seen.add((try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? [])
            if name == "wait.jpg" { begin.yield(); try? await Task.sleep(for: .seconds(600)) }
            return name == "none.jpg" ? nil : picture
        }
        #expect(await maker.make(for: file, name: "a.jpg", mime: nil, item: "node-1234", writes: { $0(); return true }) == picture)
        #expect(marks().isEmpty)
        #expect(await maker.make(for: file, name: "none.jpg", mime: nil, item: "none", writes: { $0(); return true }) == nil)
        #expect(marks().isEmpty)
        let save = Task { [file] in await maker.make(for: file, name: "wait.jpg", mime: nil, item: "wait", writes: { $0(); return true }) }
        for await _ in began { break }
        save.cancel()
        #expect(await save.value == nil)
        while !marks().isEmpty, !Task.isCancelled { await Task.yield() }
        #expect(marks().isEmpty)
        #expect(seen.all.count == 3 && !seen.all.contains { $0.contains("node-1234") || $0.contains("a.jpg") })
    }

    /* Files saves many at once. Fails if two pictures are made at a time, or a save is left without its own. */
    @Test func picturesAreMadeOneAtATime() async {
        defer { try? FileManager.default.removeItem(at: folder) }
        let running = LockedSteps(), file = file
        let maker = PreviewsAtSave(folder: folder) { _, name, _ in
            running.add(1)
            try? await Task.sleep(for: .milliseconds(5))
            running.add(-1)
            return Data(name.utf8)
        }
        await withTaskGroup(of: Bool.self) { saves in
            for n in 0 ..< 20 { saves.addTask { await maker.make(for: file, name: "\(n).jpg", mime: nil, item: "\(n)", writes: { $0(); return true }) == Data("\(n).jpg".utf8) } }
            for await own in saves { #expect(own) }
        }
        #expect(running.all == (0 ..< 20).flatMap { _ in [1, -1] })
    }

    /*
     * A decoder that doesn't answer. Fails if the save waits for it, if another picture is made beside what it still holds, if its
     * late answer goes to another file, or if nobody gets a picture once it is through.
     */
    @Test(.timeLimit(.minutes(1))) func aPictureThatNeverComesIsNotWaitedFor() async {
        defer { try? FileManager.default.removeItem(at: folder) }
        let (late, answer) = AsyncStream.makeStream(of: Data.self)
        let maker = PreviewsAtSave(folder: folder, wait: .milliseconds(200)) { _, name, _ in
            guard name == "stuck.jpg" else { return Data(name.utf8) }
            // Deaf to being cancelled, as a decoder is.
            return await Task.detached { var got: Data?; for await data in late { got = data; break }; return got }.value
        }
        let make = { @Sendable [file] (name: String) in await maker.make(for: file, name: name, mime: nil, item: name, writes: { $0(); return true }) }
        #expect(await make("stuck.jpg") == nil)
        #expect(await make("beside.jpg") == nil)
        #expect(marks() == [maker.mark("stuck.jpg").lastPathComponent])
        answer.yield(Data("stuck".utf8))
        while !marks().isEmpty, !Task.isCancelled { await Task.yield() }
        var next: Data?
        while next == nil, !Task.isCancelled { next = await make("next.jpg") }
        #expect(next == Data("next.jpg".utf8))
    }

    #if os(macOS)
    /*
     * Three saves at once, each picture taking longer than half the wait. Fails if a save waits for its turn and then for its own. In a
     * process of its own, as the next one: beside the other tests a second can be ten.
     */
    @Test(.timeLimit(.minutes(1))) func theWaitForATurnCounts() async {
        defer { try? FileManager.default.removeItem(at: folder) }
        await #expect(processExitsWith: .success) { [path = folder.path as String] in
            let maker = PreviewsAtSave(folder: URL(fileURLWithPath: path), wait: .seconds(3)) { _, name, _ in
                try? await Task.sleep(for: .milliseconds(1_800))
                return Data(name.utf8)
            }
            let made = await withTaskGroup(of: Data?.self) { saves in
                for n in 0 ..< 3 { saves.addTask { await maker.make(for: URL(fileURLWithPath: "/nowhere"), name: "\(n).jpg", mime: nil, item: "\(n)", writes: { $0(); return true }) } }
                return await saves.reduce(into: 0) { $0 += $1 == nil ? 0 : 1 }
            }
            #expect(made == 1)
        }
    }

    /*
     * A disk so slow that the mark takes all the time there was. Fails if the save, or one behind it, waits for the mark, if a picture
     * is made all the same, or if the mark stays: no later try would get one.
     */
    @Test(.timeLimit(.minutes(1))) func theMarkCounts() async {
        defer { try? FileManager.default.removeItem(at: folder) }
        await #expect(processExitsWith: .success) { [path = folder.path as String] in
            let asked = LockedSteps(), picture = Data("picture".utf8), maker = PreviewsAtSave(folder: URL(fileURLWithPath: path), wait: .milliseconds(100)) { _, _, _ in asked.add(1); return picture }
            let make = { @Sendable (slow: Double) in
                await maker.make(for: URL(fileURLWithPath: "/nowhere"), name: "a.jpg", mime: nil, item: "a", writes: { $0(); Thread.sleep(forTimeInterval: slow); return true })
            }
            let took = await ContinuousClock().measure {
                await withTaskGroup(of: Data?.self) { saves in
                    for _ in 0 ..< 3 { saves.addTask { await make(8) } }
                    for await made in saves { #expect(made == nil) }
                }
            }
            #expect(took < .seconds(5), "\(took)")
            let marks = { (try? FileManager.default.contentsOfDirectory(atPath: path)) ?? [] }
            while !marks().isEmpty { try? await Task.sleep(for: .milliseconds(20)) }
            #expect(asked.all.isEmpty)
            var next: Data?
            while next == nil { next = await make(0) }
        }
    }
    #endif

    /*
     * The mark is through just when the time is over, and nobody was told yet. Fails if a picture is begun all the same: a decoder
     * can't be stopped.
     */
    @Test func nothingIsBegunOnceTheMarkTookTheTime() async {
        defer { try? FileManager.default.removeItem(at: folder) }
        let asked = LockedSteps(), wait = Duration.milliseconds(5)
        let maker = PreviewsAtSave(folder: folder, wait: wait) { _, _, _ in asked.add(1); return nil }
        for n in 0 ..< 200 {
            _ = await maker.make(for: file, name: "a.jpg", mime: nil, item: "\(n)", writes: {
                let over = ContinuousClock.now + wait
                $0()
                while over > .now {}
                return true
            })
        }
        #expect(asked.all.isEmpty)
    }

    /* Fails if a picture is made for a save called off while its mark was written. */
    @Test(.timeLimit(.minutes(1))) func aSaveCalledOffAtItsMarkHasNoPicture() async {
        defer { try? FileManager.default.removeItem(at: folder) }
        let asked = LockedSteps(), (began, begin) = AsyncStream.makeStream(of: Void.self), written = DispatchSemaphore(value: 0)
        let maker = PreviewsAtSave(folder: folder) { _, _, _ in asked.add(1); return nil }
        let save = Task { [file] in await maker.make(for: file, name: "a.jpg", mime: nil, item: "a", writes: { $0(); begin.yield(); written.wait(); return true }) }
        for await _ in began { break }
        save.cancel()
        #expect(await save.value == nil)
        written.signal()
        while !marks().isEmpty, !Task.isCancelled { try? await Task.sleep(for: .milliseconds(5)) }
        #expect(asked.all.isEmpty)
    }

    /* Fails if a document waits behind a picture that takes its time, or is marked. */
    @Test(.timeLimit(.minutes(1))) func whatHasNoPictureWaitsForNone() async {
        defer { try? FileManager.default.removeItem(at: folder) }
        let (began, begin) = AsyncStream.makeStream(of: Void.self)
        let maker = PreviewsAtSave(folder: folder) { _, _, _ in begin.yield(); try? await Task.sleep(for: .seconds(600)); return nil }
        let save = Task { [file] in await maker.make(for: file, name: "a.jpg", mime: nil, item: "a", writes: { $0(); return true }) }
        for await _ in began { break }
        #expect(await maker.make(for: file, name: "a.pdf", mime: "application/pdf", item: "b", writes: { _ in Issue.record("marked"); return false }) == nil)
        #expect(marks().count == 1)
        save.cancel()
        _ = await save.value
    }

    /* One of several saves is called off. Fails if the one after it begins beside its decoder, or goes without its picture. */
    @Test(.timeLimit(.minutes(1))) func theNextWaitsForWhatACancelledOneBegan() async {
        defer { try? FileManager.default.removeItem(at: folder) }
        let (began, begin) = AsyncStream.makeStream(of: Void.self)
        let (end, ending) = AsyncStream.makeStream(of: Void.self)
        let maker = PreviewsAtSave(folder: folder) { _, name, _ in
            guard name == "first.jpg" else { return Data(name.utf8) }
            begin.yield()
            return await Task.detached { for await _ in end { break }; return Data("first".utf8) }.value
        }
        let make = { @Sendable [file] (name: String) in await maker.make(for: file, name: name, mime: nil, item: name, writes: { $0(); return true }) }
        let first = Task { await make("first.jpg") }
        for await _ in began { break }
        first.cancel()
        // Its save is over at once: nobody waits for a picture it won't have.
        #expect(await first.value == nil)
        let second = Task { await make("second.jpg") }
        try? await Task.sleep(for: .milliseconds(50))
        ending.yield()
        #expect(await second.value == Data("second.jpg".utf8))
    }

    /* Signed out, or no room for the mark: nothing is written, and nothing is made that couldn't be marked. */
    @Test func withoutAMarkNothingIsMade() async {
        defer { try? FileManager.default.removeItem(at: folder) }
        let asked = LockedSteps(), picture = picture
        let maker = PreviewsAtSave(folder: folder) { _, _, _ in asked.add(1); return picture }
        #expect(await maker.make(for: file, name: "a.jpg", mime: nil, item: "a", writes: { _ in true }) == nil)
        // The account went while it was written: it goes too.
        #expect(await maker.make(for: file, name: "a.jpg", mime: nil, item: "a", writes: { $0(); return false }) == nil)
        #expect(asked.all.isEmpty && marks().isEmpty)
    }

    /* Fails if marks nobody comes back to pile up, or a fresh one goes with them. */
    @Test func anOldMarkGoes() async throws {
        defer { try? FileManager.default.removeItem(at: folder) }
        let picture = picture
        let maker = PreviewsAtSave(folder: folder) { _, _, _ in picture }
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        for (item, days) in [("old", 8.0), ("fresh", 6.0)] {
            try Data().write(to: maker.mark(item))
            try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSinceNow: -days * 24 * 3600)], ofItemAtPath: maker.mark(item).path)
        }
        #expect(await maker.make(for: file, name: "a.jpg", mime: nil, item: "new", writes: { $0(); return true }) == picture)
        #expect(marks() == [maker.mark("fresh").lastPathComponent])
    }
}

private final class LockedNames: @unchecked Sendable {
    private let lock = NSLock()
    private var names: [String] = []
    func add(_ more: [String]) { lock.withLock { names += more } }
    var all: [String] { lock.withLock { names } }
}
