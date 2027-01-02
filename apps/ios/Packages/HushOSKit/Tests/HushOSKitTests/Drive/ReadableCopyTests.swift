import Foundation
import os
import Testing
@testable import HushOSKit

/* A readable copy stays while somebody has it, and goes with the last of them (ReadableCopy). */
@Suite struct ReadableCopyTests {
    private let temporary = FileManager.default.temporaryDirectory.appendingPathComponent("copies-\(UUID().uuidString)", isDirectory: true)
    private let item = UUID().uuidString.lowercased()
    private let account = CopyEpoch()

    /* It broke off by itself. */
    private struct Away: Error {}

    private func use(_ version: String = "v1", _ name: String = "Letter.docx", family: String? = nil) throws -> CopyUse {
        TemporaryCopies.use(try #require(TemporaryCopies.openedFolder(itemId: item, version: version, familyWorkspace: family, in: temporary)), name,
                            gate: TemporaryCopies.copyGate(familyWorkspace: family, account: account))
    }

    private static func write(_ copy: ReadableCopy) throws {
        try copy.gate.perform {
            try FileManager.default.createDirectory(at: copy.file.deletingLastPathComponent(), withIntermediateDirectories: true)
            try Data("a letter".utf8).write(to: copy.file)
        }
    }

    private func opened(_ version: String = "v1", _ name: String = "Letter.docx", family: String? = nil) async throws -> CopyUse {
        let copy = try use(version, name, family: family)
        try await copy.whole { try Self.write($0) }
        return copy
    }

    private func has(_ file: URL) -> Bool { FileManager.default.fileExists(atPath: file.path) }
    /* What lies there, by its path, folders included. */
    private var left: [String] { FileManager.default.enumerator(atPath: temporary.path)?.compactMap { $0 as? String } ?? [] }

    /* Lets go of it, whatever the compiler thinks of its last use. */
    private func end(_ copy: inout CopyUse?) { copy = nil }

    /* The viewer closes while the file is being sent. Fails if the copy goes from under the share sheet, or stays once both are done. */
    @Test func aCopyGoesWithTheLastThatHasIt() async throws {
        defer { try? FileManager.default.removeItem(at: temporary) }
        var viewer: CopyUse? = try await opened()
        let file = try #require(viewer).file
        var sheet = viewer?.handed()
        let (other, renamed) = (try await opened("v2"), try await opened("v1", "Letter 2.docx"))
        end(&viewer)
        #expect(has(file))
        end(&sheet)
        #expect(!has(file))
        #expect(has(other.file) && has(renamed.file), "another version of it, or the same under another name, is somebody else's")
        withExtendedLifetime((other, renamed)) {}
    }

    /*
     * The app locks with one file on screen and another on its way to an app, which goes on. Fails if what is shown outlives the
     * lock, if what is handed over goes before its end, or if it is still there after it, the account signed out meanwhile or not.
     */
    @Test(arguments: [false, true]) func theLockLeavesOnlyWhatIsBeingHandedOver(signedOut: Bool) async throws {
        defer { try? FileManager.default.removeItem(at: temporary) }
        let shown = try await opened()
        let link = TemporaryCopies.use(TemporaryCopies.linkFolder(itemId: item, version: "v1", in: temporary), "Letter.docx", gate: TemporaryCopies.copyGate(familyWorkspace: nil, account: account))
        try await link.whole { try Self.write($0) }
        var sent: CopyUse? = try await opened("v2")
        let file = try #require(sent).file
        var sheet = sent?.handed()
        end(&sent)
        TemporaryCopies.dropCached(in: temporary)
        #expect(!has(shown.file) && !has(link.file) && !shown.stands)
        #expect(has(file))
        if signedOut { TemporaryCopies.endAccount(account) }
        // An app that may read later was picked before the lock, and the sheet says so only now.
        sheet?.given()
        end(&sheet)
        #expect(!has(file))
    }

    /* Whose end isn't known keeps its copy past the viewer opened over it since. Fails if that viewer's closing takes it, or if the lock leaves it. */
    @Test func aCopyThatWasGivenStaysUntilTheLock() async throws {
        defer { try? FileManager.default.removeItem(at: temporary) }
        var sent: CopyUse? = try await opened()
        let file = try #require(sent).file
        sent?.given()
        end(&sent)
        #expect(has(file))
        var viewer: CopyUse? = try await opened()
        #expect(viewer?.file == file)
        end(&viewer)
        #expect(has(file))
        TemporaryCopies.dropCached(in: temporary)
        #expect(!has(file))
    }

    /*
     * A page from before the lock ends after the unlock, and one file was on its way to another app through it. Fails if anybody joins a
     * copy from before the lock, or if a goodbye from before it takes the copy opened since.
     */
    @Test func nobodyHasACopyAfterTheLock() async throws {
        defer { try? FileManager.default.removeItem(at: temporary) }
        var before: CopyUse? = try await opened()
        var sheet = before?.handed()
        let file = try #require(sheet).file
        TemporaryCopies.dropCached(in: temporary)
        #expect(before?.another() == nil && before?.handed() == nil)
        let since = try await opened()
        #expect(since.file != file && has(since.file) && has(file))
        end(&before)
        #expect(has(file))
        end(&sheet)
        #expect(!has(file) && has(since.file) && since.stands)
        withExtendedLifetime(since) {}
    }

    /* A download is under way as the app locks. Fails if it still writes, or makes its folder again, or if whoever waits for it goes on waiting. */
    @Test func nothingIsWrittenAfterTheLock() async throws {
        defer { try? FileManager.default.removeItem(at: temporary) }
        let (copy, gone) = (try use(), AsyncStream<Bool>.makeStream()), temporary = temporary
        await #expect(throws: CancellationError.self) {
            try await copy.whole { making in
                try Self.write(making)
                TemporaryCopies.dropCached(in: temporary)
                gone.continuation.yield((try? Self.write(making)) == nil)
                // It isn't told: whoever waits is let go of all the same.
                try? await Task.sleep(for: .seconds(60))
            }
        }
        #expect(await gone.stream.first { _ in true } == true)
        #expect(left == [])
        withExtendedLifetime(copy) {}
    }

    /* A file tapped as the app locks is asked for only after it, by the session from before. Fails if a readable copy is made then. */
    @Test func nothingIsCopiedOnceTheAppLocked() async throws {
        defer { try? FileManager.default.removeItem(at: temporary) }
        let before = TemporaryCopies.session(account)
        TemporaryCopies.endAccount(account, locked: true)
        let folder = try #require(TemporaryCopies.openedFolder(itemId: item, version: "v1", familyWorkspace: nil, in: temporary))
        let asked = TemporaryCopies.use(folder, "Letter.docx", gate: TemporaryCopies.copyGate(familyWorkspace: nil, session: before))
        await #expect(throws: CancellationError.self) { try await asked.whole { try Self.write($0) } }
        #expect(left == [])
    }

    /*
     * One viewer closes as the next opens the same file, over and over. Fails if a reader that has the copy finds the file and then
     * loses it: joining it and its last end are one step each, under one lock.
     */
    @Test func nobodyIsGivenACopyThatIsGoing() async throws {
        defer { try? FileManager.default.removeItem(at: temporary) }
        let lost = try await withThrowingTaskGroup(of: Int.self) { group in
            for _ in 0 ..< 4 {
                group.addTask {
                    var lost = 0
                    for turn in 0 ..< 1_500 {
                        let copy = try await opened()
                        let found = copy.stands && has(copy.file)
                        if turn % 8 == 0 { await Task.yield() }
                        if !found || !has(copy.file) { lost += 1 }
                        withExtendedLifetime(copy) {}
                    }
                    return lost
                }
            }
            return try await group.reduce(0, +)
        }
        #expect(lost == 0)
        #expect(left == ["opened", "opened/own"])
    }

    /*
     * Two want the same file while it comes down. Fails if the first one's going takes the download from the second, if it is fetched twice,
     * if an error reaches only one of them, or if it goes on once nobody waits.
     */
    @Test func aDownloadIsItsCopysAndNotWhoeversAskedFirst() async throws {
        defer { try? FileManager.default.removeItem(at: temporary) }
        let (runs, answer) = (OSAllocatedUnfairLock(initialState: 0), OSAllocatedUnfairLock<Bool?>(initialState: nil))
        func wanting() -> Task<Bool, Error> {
            Task {
                let copy = try use()
                try await copy.whole { copy in
                    runs.withLock { $0 += 1 }
                    while answer.withLock({ $0 }) == nil { try await Task.sleep(for: .milliseconds(5)) }
                    if answer.withLock({ $0 }) == false { throw Away() }
                    try Self.write(copy)
                }
                return has(copy.file)
            }
        }
        /* The second comes while the first one's runs. */
        func two() async throws -> (Task<Bool, Error>, Task<Bool, Error>) {
            answer.withLock { $0 = nil }
            let before = runs.withLock { $0 }, first = wanting()
            while runs.withLock({ $0 }) == before { try await Task.sleep(for: .milliseconds(5)) }
            let second = wanting()
            try await Task.sleep(for: .milliseconds(200))
            return (first, second)
        }
        var (first, second) = try await two()
        first.cancel()
        await #expect(throws: CancellationError.self) { try await first.value }
        answer.withLock { $0 = true }
        #expect(try await second.value)
        #expect(runs.withLock { $0 } == 1 && left == ["opened", "opened/own"])

        (first, second) = try await two()
        answer.withLock { $0 = false }
        for one in [first, second] { await #expect(throws: Away.self) { try await one.value } }
        #expect(runs.withLock { $0 } == 2)

        // Both go: whoever comes then has a download of their own, not one that was called off.
        (first, second) = try await two()
        for one in [first, second] { one.cancel() }
        for one in [first, second] { await #expect(throws: CancellationError.self) { try await one.value } }
        (first, second) = try await two()
        answer.withLock { $0 = true }
        #expect(try await first.value)
        #expect(try await second.value)
        #expect(runs.withLock { $0 } == 4 && left == ["opened", "opened/own"])
    }

    /*
     * A download broke off, and is tried again. Fails if the second try doesn't find what the first left, or if that stays on the
     * phone once the second one is called off.
     */
    @Test func aDownloadThatBrokeOffGoesOnOnce() async throws {
        defer { try? FileManager.default.removeItem(at: temporary) }
        var first: CopyUse? = try use()
        await #expect(throws: Away.self) {
            try await first?.whole { copy in
                try Self.write(copy)
                throw Away()
            }
        }
        TemporaryCopies.brokeOff(first)
        let file = try #require(first).file
        end(&first)
        #expect(has(file))
        let begun = AsyncStream<Bool>.makeStream()
        let second = Task {
            let copy = try use()
            try await copy.whole { copy in
                begun.continuation.yield(FileManager.default.fileExists(atPath: copy.file.path))
                try await Task.sleep(for: .seconds(60))
            }
        }
        #expect(await begun.stream.first { _ in true } == true)
        second.cancel()
        _ = await second.result
        #expect(!has(file))
    }

    /* A family is let go of on this phone with one of its files open. Fails if anybody is still given that copy, whose file went with the family's folder. */
    @Test func aCopyThatWentWithItsFamilyIsNobodys() async throws {
        defer { try? FileManager.default.removeItem(at: temporary) }
        let family = UUID().uuidString, open = try await opened(family: family)
        TemporaryCopies.forgetFamily([family], in: temporary)
        #expect(!open.stands && open.another() == nil)
        let again = try await opened(family: family)
        #expect(again.file != open.file && again.stands && has(again.file))
        withExtendedLifetime(again) {}
    }

    /*
     * A page closes, and something of it is kept after it, as SwiftUI does. Fails if the copy stays as long as that, or if its end, said
     * twice then, takes the copy from another page that has it.
     */
    @Test func aPageThatClosedHasNoCopyThoughItIsStillHeld() async throws {
        defer { try? FileManager.default.removeItem(at: temporary) }
        let page = try await opened(), other = try #require(page.another())
        page.letGo()
        page.letGo()
        #expect(!page.stands && page.another() == nil && other.stands && has(other.file))
        other.letGo()
        #expect(!has(other.file))
        withExtendedLifetime((page, other)) {}
    }

    /*
     * A file is open on a page, closed, another opened, and the page is taken away, one file still on its way to it. Fails if any of them
     * is there after its end, or if the page can't show another once one was closed.
     */
    @MainActor @Test func aPageTakenAwayLeavesNoCopyAndTakesNone() async throws {
        defer { try? FileManager.default.removeItem(at: temporary) }
        let page = PageCopy()
        let first = try await opened(), second = try await opened("v2"), third = try await opened("v3"), late = try await opened("v4")
        #expect(page.show(first) && has(first.file))
        page.closed()
        #expect(!has(first.file))
        #expect(page.show(second) && page.show(third))
        #expect(!has(second.file) && has(third.file), "the one shown in its place ends the one before")
        page.end()
        #expect(!has(third.file))
        #expect(!page.show(late) && !has(late.file))
        withExtendedLifetime((first, second, third, late)) {}
    }

    /*
     * A file is still coming down in a folder two levels in, and one goes back from there: the page before it goes on. Fails if that
     * file is shown, and kept, after its page; if the page before loses what it waits for; if the next folder opened there can show
     * nothing; or if any page takes one once the first is gone.
     */
    @MainActor @Test func aFolderLeftTakesNoCopyAndTheOneBeforeGoesOn() async throws {
        defer { try? FileManager.default.removeItem(at: temporary) }
        let pages = PageCopies(), before = pages.page(1), left = pages.page(2)
        let shown = try await opened(), late = try await opened("v2"), here = try await opened("v3"), next = try await opened("v4"), last = try await opened("v5")
        #expect(left.show(shown))
        pages.end(from: 2)
        #expect(!has(shown.file))
        #expect(!left.show(late) && !has(late.file))
        #expect(before.show(here) && has(here.file))
        #expect(pages.page(2).show(next) && has(next.file))
        pages.end(from: 0)
        #expect(!has(here.file) && !has(next.file))
        #expect(!pages.page(1).show(last) && !has(last.file))
        withExtendedLifetime((shown, late, here, next, last)) {}
    }

    /* Whoever named it. Fails if a copy is written, or takes something with it, outside its own folder. */
    @Test func aNameIsNeverAPathOutOfTheCopysFolder() async throws {
        defer { try? FileManager.default.removeItem(at: temporary) }
        let beside = temporary.appendingPathComponent("opened/own/\(item)/v1/note.txt")
        try FileManager.default.createDirectory(at: beside.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("x".utf8).write(to: beside)
        var copy: CopyUse? = try await opened("v1", "../note.txt")
        #expect(copy?.file.deletingLastPathComponent().deletingLastPathComponent().path == beside.deletingLastPathComponent().path)
        end(&copy)
        #expect(left.last == "opened/own/\(item)/v1/note.txt")
    }

    /* Fails if a copy goes while a printer, a nearby phone, another app or the photo library may still be reading it. */
    @Test func whoseEndIsNotKnownKeepsTheCopy() {
        let (picture, video) = (URL(fileURLWithPath: "/a/Beach.heic"), URL(fileURLWithPath: "/a/Beach.mov"))
        for activity in ["com.apple.UIKit.activity.AirDrop", "com.apple.UIKit.activity.Print", "com.apple.UIKit.activity.Mail", "org.example.app.share"] {
            #expect(CopyUse.readsLater(picture, activity, completed: true), "\(activity)")
        }
        #expect(CopyUse.readsLater(video, "com.apple.UIKit.activity.SaveToCameraRoll", completed: true))
        #expect(!CopyUse.readsLater(picture, nil, completed: false))
    }

    /* What a crash left. Fails if a copy opened from a link waits a day. */
    @Test func aStartTakesWhatWasLeft() throws {
        defer { try? FileManager.default.removeItem(at: temporary) }
        let left = ["opened/own/\(item)/v1/a/Letter.docx", "links/\(item)/v1/b/Letter.docx"].map { temporary.appendingPathComponent($0) }
        for file in left {
            try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            try Data("a letter".utf8).write(to: file)
        }
        TemporaryCopies.sweep(in: temporary, launched: true)
        #expect(!left.contains(where: has))
    }

    /*
     * One file is tapped, then another, and the first comes down last. Fails if it takes the place of the newer one, on screen or in what
     * waits for its page, if its copy stays, or if one tapped again while it comes doesn't open.
     */
    @MainActor @Test func theLastTapDecidesWhatOpens() async throws {
        defer { try? FileManager.default.removeItem(at: temporary) }
        let (taps, first, second) = (TappedCopies(), NodeRef(workspaceId: "w", nodeId: "first"), NodeRef(workspaceId: "w", nodeId: "second"))
        let (one, two) = (taps.tap(first), taps.tap(second))
        var (late, newer): (CopyUse?, CopyUse?) = (try await opened("late"), try await opened("newer"))
        let (lateFile, newerFile) = (try #require(late).file, try #require(newer).file)
        #expect(taps.opens(second, newer, two))
        end(&newer)
        #expect(!taps.opens(first, late, one))
        end(&late)
        #expect(!has(lateFile) && has(newerFile))
        #expect(taps.take(first) == nil)
        var page = taps.take(second)
        #expect(page?.file == newerFile && has(newerFile))
        end(&page)
        #expect(!has(newerFile))

        // Tapped once more while both come: the first is the last again.
        taps.again(first)
        #expect(!taps.isLast(two) && taps.isLast(one))
        var unseen: CopyUse? = try await opened("unseen")
        let file = try #require(unseen).file
        #expect(taps.opens(first, unseen, one))
        end(&unseen)
        #expect(has(file))
        taps.letGo(one)
        #expect(!has(file), "no page came for it")
        taps.ended(first, one)
        taps.again(first)
        let three = taps.tap(second)
        taps.again(first)
        #expect(taps.isLast(three), "what has come already isn't on its way")
    }
}
