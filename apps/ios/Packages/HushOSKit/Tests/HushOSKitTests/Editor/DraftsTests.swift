import Foundation
import HushOSCore
import Synchronization
import Testing
@testable import HushOSKit

/*
 * Drafts on the phone: the store keeps only sealed records, within the caps, and drops what can never be shown; the
 * restore decision follows the version the text started from; the write turn carries a burst of typing into one write.
 * The sign-out wipe is AccountStoreTests' (local/drafts is one of the account's files).
 */
extension DraftStore {
    /* Written by an editor that opened just now. */
    @discardableResult
    func write(_ draft: Draft, at place: DraftPlace, key: Data) -> Bool { write(draft, at: place, key: key, asked: generation) }
    @discardableResult
    func write(_ work: PictureWork, of bytes: Data, at place: DraftPlace, key: Data) -> Bool { write(work, of: bytes, at: place, key: key, asked: generation) }
}

@Suite final class DraftsTests {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("drafts-" + UUID().uuidString, isDirectory: true)
    let key = Data((1...32).map { UInt8($0) })
    let place = DraftPlace(userId: "6B1A3F0E-2C4D-4E5F-8A9B-0C1D2E3F4A5B", workspaceId: "0d4f2a1b-9c8e-4f7a-b6d5-e4c3b2a1f0e9",
                           nodeId: "5f0c1d2e-3a4b-4c5d-9e6f-7a8b9c0d1e2f")
    static let base = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d"
    static let now: UInt64 = 1_763_650_440_000
    static let day: UInt64 = 24 * 60 * 60 * 1000

    deinit { try? FileManager.default.removeItem(at: folder) }

    func store(now: UInt64 = DraftsTests.now) -> DraftStore { DraftStore(folder: folder, now: { now }) }

    func draft(_ text: String, savedAt: UInt64 = DraftsTests.now) -> Draft {
        Draft(frame: DraftFrame(baseVersionId: Self.base, format: TextFormat(encoding: .utf8, lineEnding: .lf, mixed: false),
                                savedAt: savedAt),
              text: text, selection: DraftSelection(from: 2, to: 4), sourceVersionId: Self.base)
    }

    func node(_ n: Int) -> DraftPlace {
        DraftPlace(userId: place.userId, workspaceId: place.workspaceId, nodeId: String(format: "5f0c1d2e-3a4b-4c5d-9e6f-%012d", n))
    }

    func everything() -> String {
        let files = store().names().map { folder.appendingPathComponent($0) }
        return files.map { (try? String(contentsOf: $0, encoding: .utf8)) ?? "" }.joined(separator: "\n")
    }

    @Test func keepsOnlyCiphertextAndGivesTheTextBackToTheSameAccountAndFile() throws {
        #expect(store().write(draft("draft canary"), at: place, key: key))
        let kept = everything()
        #expect(!kept.contains("canary"))
        // Nothing that names the file: no node id, no version id.
        #expect(!kept.contains(place.nodeId))
        #expect(!kept.contains(Self.base))
        let read = try #require(store().read(at: place, key: key).draft)
        #expect(read.text == "draft canary")
        #expect(read.selection == DraftSelection(from: 2, to: 4))
        #expect(read.frame.baseVersionId == Self.base)
        // Another file, or another account's key: nothing found.
        #expect(store().read(at: node(9), key: key).isAbsent)
        #expect(store().read(at: place, key: Data(repeating: 9, count: 32)).isAbsent)
    }

    @Test func oneDraftPerFileTheLastWriteWins() throws {
        store().write(draft("first"), at: place, key: key)
        store().write(draft("second", savedAt: Self.now + 1), at: place, key: key)
        #expect(try #require(store().read(at: place, key: key).draft).text == "second")
        #expect(store().count == 1)
    }

    @Test func aChangedRecordIsDeletedNeverOffered() throws {
        store().write(draft("mine"), at: place, key: key)
        let file = folder.appendingPathComponent(try #require(store().names().first))
        var record = try String(contentsOf: file, encoding: .utf8)
        // Another time beside the same sealed text: the associated data no longer holds.
        record = record.replacingOccurrences(of: String(Self.now), with: String(Self.now - 1))
        try Data(record.utf8).write(to: file)
        #expect(store().read(at: place, key: key).draft == nil)
        #expect(store().count == 0)
    }

    @Test func aFailedWriteEvictsNothingAndARecordThatCantBeReadIsNoReasonToEvict() throws {
        for n in 0..<50 { store().write(draft("d\(n)", savedAt: Self.now - 50_000 + UInt64(n)), at: node(n), key: key) }
        // Past the limit: not written, and so nothing is pushed out for it.
        let tooLong = String(repeating: "a", count: Int(draftLimits().textBytes) + 1)
        #expect(!store().write(draft(tooLong), at: node(60), key: key))
        #expect(store().count == 50)
        #expect(store().read(at: node(0), key: key).draft?.text == "d0")
        // A record whose bytes can't be parsed, recent by its date: the caps go by dates, never by reading it.
        let unreadable = folder.appendingPathComponent("unreadable.json")
        try Data("not a record".utf8).write(to: unreadable)
        store().remove(at: node(1), key: key)
        store().write(draft("new"), at: node(61), key: key)
        #expect(FileManager.default.fileExists(atPath: unreadable.path))
    }

    @Test func draftsKeepCompleteProtectionWhenLaunchReappliesTheGroupsClass() throws {
        let local = folder.appendingPathComponent("local", isDirectory: true)
        let drafts = DraftStore(folder: local.appendingPathComponent("drafts", isDirectory: true), now: { Self.now })
        #expect(drafts.write(draft("protected"), at: place, key: key))
        let other = local.appendingPathComponent("files-parents.json")
        try FileManager.default.createDirectory(at: local, withIntermediateDirectories: true)
        try Data("{}".utf8).write(to: other)
        var reclassed: [String] = []
        Unbacked.protectAll(local) { reclassed.append($0.standardizedFileURL.path) }
        let record = drafts.folder.appendingPathComponent(try #require(drafts.names().first))
        // The group's class goes on everything else in local/, never on a draft (written with complete protection).
        #expect(reclassed.contains(other.standardizedFileURL.path))
        #expect(!reclassed.contains(record.standardizedFileURL.path))
        #expect(!reclassed.contains { $0.hasPrefix(drafts.folder.standardizedFileURL.path + "/") })
    }

    @Test func thirtyDaysOldIsOfferedAndAMillisecondMoreIsDropped() throws {
        let limit = draftLimits().maxAgeMs
        store().write(draft("edge", savedAt: Self.now - limit), at: node(1), key: key)
        store().write(draft("past", savedAt: Self.now - limit - 1), at: node(2), key: key)
        #expect(store().read(at: node(1), key: key).draft?.text == "edge")
        #expect(store().read(at: node(2), key: key).draft == nil)
        #expect(store().count == 1)
    }

    @Test func fiftyAtMostTheOldestGoFirst() {
        for n in 0..<50 { store().write(draft("d\(n)", savedAt: Self.now - 50_000 + UInt64(n)), at: node(n), key: key) }
        #expect(store().count == 50)
        store().write(draft("newest"), at: node(50), key: key)
        #expect(store().count == 50)
        #expect(store().read(at: node(0), key: key).draft == nil)
        #expect(store().read(at: node(1), key: key).draft?.text == "d1")
        #expect(store().read(at: node(50), key: key).draft?.text == "newest")
    }

    @Test func textPastTheEditorsLimitIsNotKeptAndTheLastDraftStays() {
        store().write(draft("kept"), at: place, key: key)
        let tooLong = String(repeating: "a", count: Int(draftLimits().textBytes) + 1)
        #expect(!store().write(draft(tooLong), at: place, key: key))
        #expect(store().read(at: place, key: key).draft?.text == "kept")
    }

    @Test func aWriteAskedForBeforeASignOutsWipeInAnotherProcessKeepsNothing() {
        store().write(draft("before"), at: place, key: key)
        let asked = store().generation
        // Another process's store over the same folder (the Files sign-in sheet's): only what is on disk is shared.
        DraftStore(folder: folder).wipe()
        #expect(store().count == 0)
        #expect(!store().write(draft("late"), at: place, key: key, asked: asked))
        #expect(store().count == 0)
        // Asked after the wipe: kept.
        #expect(store().write(draft("after"), at: place, key: key))
    }

    static let folderTwo = "1d4f2a1b-9c8e-4f7a-b6d5-e4c3b2a1f0e9"
    static let turned = PictureWork(base: base, source: nil, parent: nil, saved: ImageEdit(), changes: ImageEdit([.rotate(turns: 1)]), known: [:], photo: "a.jpg", apart: false)
    var elsewhere: DraftPlace { DraftPlace(userId: place.userId, workspaceId: Self.folderTwo, nodeId: place.nodeId) }

    /* Fails if an end leaves a text or a picture of the folder, or takes another folder's. */
    @Test func anEndTakesAllThatIsUnsavedInItsFolderAndNothingElse() throws {
        for at in [place, node(1), elsewhere] {
            #expect(store().write(draft("mine"), at: at, key: key) && store().write(Self.turned, of: Data("a".utf8), at: at, key: key))
        }
        // Which files the folder has is asked only for what an earlier version left: reading a large family's list costs.
        #expect(store().removeWorkspace(place.workspaceId.uppercased(), userId: place.userId.uppercased(), files: { Issue.record("asked"); return [] }, key: key))
        #expect(store().names().count == 3)
        #expect(!store().read(at: elsewhere, key: key).isAbsent && store().holdsPicture(at: elsewhere, key: key))
        #expect(store().read(at: place, key: key).isAbsent && !store().holdsPicture(at: node(1), key: key))
    }

    /*
     * The end comes from another process (the Files extension's check) between an editor's open and its write. Fails if the text or the
     * picture is kept; if a folder that didn't end loses its write; or if somebody invited back into the same family can't keep a draft
     * there again.
     */
    @Test func anEndInAnotherProcessVoidsWhatWasAskedBeforeItAndNothingAfter() {
        let asked = store().generation
        #expect(DraftStore(folder: folder).removeWorkspace(place.workspaceId, userId: place.userId, files: { [] }, key: key))
        #expect(!store().write(draft("late"), at: place, key: key, asked: asked))
        #expect(!store().write(Self.turned, of: Data("late".utf8), at: place, key: key, asked: asked) && store().names().isEmpty)
        #expect(store().write(draft("its own"), at: elsewhere, key: key, asked: asked))
        let back = store().generation
        #expect(store().write(draft("invited back"), at: place, key: key, asked: back))
        #expect(store().read(at: place, key: key).draft?.text == "invited back")
        // Another folder's end since is nothing to it.
        #expect(DraftStore(folder: folder).removeWorkspace(Self.folderTwo, userId: place.userId, files: { [] }, key: key))
        #expect(store().write(draft("and again"), at: place, key: key, asked: back))
        // A sign-out takes the note of them too, and what comes after it counts from there.
        store().wipe()
        #expect(!FileManager.default.fileExists(atPath: folder.path + ".ends"))
        let next = store().generation
        #expect(store().write(draft("signed in again"), at: place, key: key, asked: next))
        #expect(store().removeWorkspace(place.workspaceId, userId: place.userId, files: { [] }, key: key))
        #expect(!store().write(draft("late"), at: place, key: key, asked: next))
    }

    /* The lock is another process's, or the disk refuses. Fails if the end is taken for done: its record would go, and the draft stay for good. */
    @Test func anEndThatCouldntTakeThemSaysSo() throws {
        store().write(draft("mine"), at: place, key: key)
        var busy = store()
        busy.activity = .expired
        var done = true
        FileLock.withLock(folder.path + ".lock") { done = busy.removeWorkspace(place.workspaceId, userId: place.userId, files: { [] }, key: key) }
        #expect(!done && store().count == 1)
        let theirs = folder.appendingPathComponent(try #require(store().names().first)).deletingLastPathComponent().path
        try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: theirs)
        #expect(!store().removeWorkspace(place.workspaceId, userId: place.userId, files: { [] }, key: key))
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: theirs)
        #expect(store().removeWorkspace(place.workspaceId, userId: place.userId, files: { [] }, key: key) && store().count == 0)
    }

    private func mode(_ mode: Int, _ path: String) throws { try FileManager.default.setAttributes([.posixPermissions: mode], ofItemAtPath: path) }

    /*
     * What an earlier version left is there, and the phone can't list the store just now. Fails if the end is taken for done, before or
     * after it took what it could; if what can't be seen is said to be absent, or taken for a file; or if a cap takes it.
     */
    @Test func whatCantBeListedIsNeverTakenForNothing() throws {
        try earlier(place, "theirs", picture: true)
        store().write(draft("since"), at: node(4), key: key)
        let files = { [place = self.place.nodeId] in [place] }
        try mode(0o300, folder.path)
        #expect(!store().removeWorkspace(place.workspaceId, userId: place.userId, files: files, key: key))
        try mode(0o700, folder.path)
        #expect(store().read(at: place, key: key).draft?.text == "theirs" && store().holdsPicture(at: place, key: key))
        // Asked for all the same then: by the time it deletes, the store may be listed again.
        try mode(0o300, folder.path)
        let later = { [folder, place = self.place.nodeId] in
            try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: folder.path)
            return [place]
        }
        #expect(store().removeWorkspace(place.workspaceId, userId: place.userId, files: later, key: key) && store().names().isEmpty)

        #expect(store().write(draft("mine"), at: place, key: key) && store().write(Self.turned, of: Data("a".utf8), at: place, key: key))
        let theirs = try store().spot(place, key: key).now.deletingLastPathComponent().path
        for unseen in [theirs, folder.path] {
            try mode(0, unseen)
            defer { try? mode(0o700, unseen) }
            #expect(store().names().isEmpty)
            if case .unavailable = store().read(at: place, key: key) {} else { Issue.record("the text is taken for none") }
            if case .unavailable = store().picture(at: place, key: key) {} else { Issue.record("the picture is taken for none") }
            #expect(!store().removePicture(at: place, key: key))
            store(now: Self.now + 40 * Self.day).keepCaps(written: "")
        }
        // Listed, but not to be looked into: its record can't be seen beside it.
        try mode(0o600, theirs)
        store().dropObjects()
        #expect(!store().removeWorkspace(place.workspaceId, userId: place.userId, files: files, key: key))
        try mode(0o700, theirs)
        #expect(store().read(at: place, key: key).draft?.text == "mine" && store().names().count == 3)
        guard case .found = store().picture(at: place, key: key) else { Issue.record("the picture is lost"); return }
    }

    /*
     * Another account signs in from the Files sheet, and an editor opens before the wipe got the lock. Fails if it reads the last
     * account's count of ends as this one's: an end after it would let its write through.
     */
    @Test func aGenerationReadWhileAWipeWaitsNeverCountsEndsOfTheOneBefore() throws {
        for _ in 1...3 { #expect(store().removeWorkspace(place.workspaceId, userId: place.userId, files: { [] }, key: key)) }
        let before = store().generation, wiped = DispatchSemaphore(value: 0)
        var asked = before
        FileLock.withLock(folder.path + ".lock") {
            DispatchQueue.global().async { [folder] in
                DraftStore(folder: folder).wipe()
                wiped.signal()
            }
            for _ in 0..<1000 where asked.wipe == before.wipe {
                usleep(5000)
                asked = store().generation
            }
        }
        wiped.wait()
        #expect(asked.wipe != before.wipe && store().write(draft("theirs"), at: elsewhere, key: key, asked: asked))
        #expect(store().removeWorkspace(place.workspaceId, userId: place.userId, files: { [] }, key: key))
        #expect(!store().write(draft("late"), at: place, key: key, asked: asked))
        #expect(!store().write(draft("the last account's"), at: elsewhere, key: key, asked: before))
    }

    /*
     * A sign-out has named itself and waits for the lock, or never gets it. Before it goes on, an editor opens and its folder ends; or a
     * second sign-out does all it has to first. Fails if the sign-out takes the note of that end with it: the editor would write again.
     */
    @Test(arguments: [false, true], [false, true]) func aWipeNeverTakesAnEndNotedSinceItBegan(again: Bool, locked: Bool) throws {
        #expect(store().removeWorkspace(Self.folderTwo, userId: place.userId, files: { [] }, key: key))
        let opened = Mutex(DraftGeneration?.none), held = Mutex(Int32(-1))
        var wiping = store()
        wiping.activity = .expired
        wiping.meanwhile = { [folder, place, key] in
            let other = DraftStore(folder: folder)
            if again { other.wipe() }
            opened.withLock { $0 = other.generation }
            #expect(other.removeWorkspace(place.workspaceId, userId: place.userId, files: { [] }, key: key))
            guard !locked else { return }
            // Another process has it from here on.
            let lock = open(folder.path + ".lock", O_RDWR)
            #expect(flock(lock, LOCK_EX | LOCK_NB) == 0)
            held.withLock { $0 = lock }
        }
        wiping.wipe()
        _ = held.withLock { close($0) }
        let asked = try #require(opened.withLock { $0 })
        #expect(!store().write(draft("late"), at: place, key: key, asked: asked))
        #expect(store().write(draft("its own"), at: elsewhere, key: key, asked: asked))
        // Without one it goes: whose folders ended is nothing to the next account.
        store().wipe()
        #expect(!FileManager.default.fileExists(atPath: folder.path + ".ends"))
    }

    /*
     * A sign-out has found an old note and is about to delete it as a folder ends in another process. Fails if it does so without the lock:
     * that end would say it is done, and its note be gone.
     */
    @Test(arguments: [false, true]) func aWipeDeletesTheOldNoteUnderTheLockOnly(taken: Bool) throws {
        #expect(store().removeWorkspace(Self.folderTwo, userId: place.userId, files: { [] }, key: key))
        let lock = open(folder.path + ".lock", O_RDWR), named = Mutex(false), opened = Mutex(DraftGeneration?.none)
        defer { close(lock) }
        if taken { #expect(flock(lock, LOCK_EX | LOCK_NB) == 0) }
        var wiping = store()
        wiping.activity = .expired
        wiping.meanwhile = { [folder, place, key] in
            // The first call comes as the sign-out has named itself, the next as it is about to delete.
            guard named.withLock({ let was = $0; $0 = true; return was }) else { return }
            flock(lock, LOCK_UN)
            var other = DraftStore(folder: folder)
            other.activity = .expired
            let asked = other.generation
            if other.removeWorkspace(place.workspaceId, userId: place.userId, files: { [] }, key: key) { opened.withLock { $0 = asked } }
        }
        wiping.wipe()
        guard let asked = opened.withLock({ $0 }) else { return }
        #expect(!store().write(draft("late"), at: place, key: key, asked: asked))
    }

    /*
     * A sign-out that never gets the lock comes as an end is being noted, and an editor opens right after it. Fails if the end is noted
     * only for the time before that sign-out: the editor would write into the folder that ended.
     */
    @Test func anEndIsNotedUnderAWipeThatCameMeanwhile() throws {
        let opened = Mutex(DraftGeneration?.none)
        var ending = store()
        ending.meanwhile = { [folder] in
            guard opened.withLock({ $0 }) == nil else { return }
            var wiping = DraftStore(folder: folder)
            wiping.activity = .expired
            wiping.wipe()
            opened.withLock { $0 = wiping.generation }
        }
        #expect(ending.removeWorkspace(place.workspaceId, userId: place.userId, files: { [] }, key: key))
        let asked = try #require(opened.withLock { $0 })
        #expect(!store().write(draft("late"), at: place, key: key, asked: asked) && store().write(draft("its own"), at: elsewhere, key: key, asked: asked))
    }

    /*
     * The disk stops answering while a draft is being written. Fails if the note of the ends, which nobody else can have changed, costs the
     * draft and the one before it; or if what may have outlived a sign-out stays.
     */
    @Test func aWriteGoesByTheLastWipeOnlyOnceItLanded() throws {
        #expect(store().removeWorkspace(Self.folderTwo, userId: place.userId, files: { [] }, key: key))
        store().write(draft("before"), at: place, key: key)
        let asked = store().generation
        for (file, kept) in [(".ends", true), (".generation", false)] {
            let path = folder.path + file
            if file == ".generation" { try Data(try #require(asked.wipe).utf8).write(to: URL(fileURLWithPath: path)) }
            var writing = store()
            writing.meanwhile = { try? FileManager.default.setAttributes([.posixPermissions: 0], ofItemAtPath: path) }
            #expect(writing.write(draft("since"), at: place, key: key, asked: asked) == kept)
            try mode(0o600, path)
            #expect(writing.write(Self.turned, of: Data("a".utf8), at: place, key: key, asked: asked) == kept)
            try mode(0o600, path)
            #expect(store().read(at: place, key: key).draft?.text == (kept ? "since" : nil))
            #expect(store().holdsPicture(at: place, key: key) == kept)
        }
    }

    /*
     * The note of the ends can't be read just now, then is damaged. Fails if the first is more than no answer; or if the second keeps
     * every later draft from being kept and every end from being done, or lets an editor open since before it write.
     */
    @Test(arguments: [false, true], 0 ..< 5) func aNoteThatCantBeReadIsNoAnswerAndADamagedOneBeginsAnew(byAnEnd: Bool, damaged: Int) throws {
        let note = URL(fileURLWithPath: folder.path + ".ends")
        #expect(store().removeWorkspace(Self.folderTwo, userId: place.userId, files: { [] }, key: key))
        let open = store().generation
        #expect(store().write(draft("mine"), at: place, key: key, asked: open))
        let noted = try Data(contentsOf: note)
        try mode(0, note.path)
        #expect(!store().write(draft("unsure"), at: place, key: key, asked: open) && store().generation.wipe == nil)
        #expect(!store().removeWorkspace(place.workspaceId, userId: place.userId, files: { [] }, key: key))
        try mode(0o600, note.path)
        #expect(try Data(contentsOf: note) == noted && store().generation == open && store().read(at: place, key: key).draft?.text == "mine")

        let wipe = try #require(open.wipe)
        let made = { (count: UInt64, folders: String) in #"{"wipe":"\#(wipe)","count":\#(count),"folders":{\#(folders)}}"# }
        let damage = ["{", made(1, #""x":2"#), made(1, #""x":0"#), made(1, #""x":1,"y":1"#), made(.max, "")][damaged]
        try Data(damage.utf8).write(to: note)
        #expect(!store().write(draft("unsure"), at: place, key: key, asked: open))
        if byAnEnd {
            #expect(store().removeWorkspace(place.workspaceId, userId: place.userId, files: { [] }, key: key) && store().count == 0)
        }
        let next = store().generation
        #expect(!store().write(draft("open since before"), at: elsewhere, key: key, asked: open))
        #expect(store().write(draft("opened again"), at: place, key: key, asked: next))
        #expect(store().removeWorkspace(place.workspaceId, userId: place.userId, files: { [] }, key: key) && store().count == 0)
        #expect(!store().write(draft("late"), at: place, key: key, asked: next))
    }

    /* As versions before 2.0.0 kept them: straight in the store. */
    private func earlier(_ at: DraftPlace, _ text: String, picture: Bool = false) throws {
        #expect(store().write(draft(text), at: at, key: key))
        if picture {
            #expect(store().write(Self.turned, of: Data(text.utf8), at: at, key: key))
        }
        let spot = try store().spot(at, key: key)
        let (from, slot) = (spot.now.deletingLastPathComponent(), spot.now.lastPathComponent)
        for name in try FileManager.default.contentsOfDirectory(atPath: from.path) where name.hasPrefix(slot) {
            try FileManager.default.moveItem(at: from.appendingPathComponent(name), to: folder.appendingPathComponent(name))
        }
    }

    /*
     * HushOS stopped between a file's new record and the removal of its old one, with as many files kept as there may be. Fails if the file
     * counts twice, so that somebody else's draft goes, or if an old record goes that no new one of its kind has replaced.
     */
    @Test func aRecordKeptBothWaysCountsOnce() throws {
        try earlier(node(1), "from before", picture: true)
        store().write(draft("since"), at: node(1), key: key)
        try earlier(node(2), "from before")
        for n in 3 ..< 50 { store().write(draft("d\(n)", savedAt: Self.now - 50_000 + UInt64(n)), at: node(n), key: key) }
        let spot = try store().spot(node(49), key: key), text = "json"
        try FileManager.default.copyItem(at: spot.now.appendingPathExtension(text), to: spot.old.appendingPathExtension(text))
        #expect(store().write(draft("again"), at: node(48), key: key))
        #expect(store().read(at: node(3), key: key).draft?.text == "d3")
        #expect(store().read(at: node(49), key: key).draft?.text == "d49")
        #expect(store().read(at: node(2), key: key).draft?.text == "from before" && store().holdsPicture(at: node(1), key: key))
        #expect(!FileManager.default.fileExists(atPath: spot.old.appendingPathExtension(text).path))
    }

    /* Fails if an update loses what was unsaved, if the earlier text stays beside or before the one written since, or if a removal leaves it to come back. */
    @Test func whatAnEarlierVersionKeptIsFoundReplacedAndRemoved() throws {
        try earlier(place, "from before", picture: true)
        #expect(!store().read(at: place, key: key).isAbsent && store().holdsPicture(at: place, key: key))
        #expect(store().read(at: place, key: key).draft?.text == "from before")
        guard case .found(let work, let bytes) = store().picture(at: place, key: key) else { Issue.record("the picture is lost"); return }
        #expect(bytes == Data("from before".utf8))
        // HushOS stopped between the new record and the old one's removal: the new one is what comes back.
        let old = try store().spot(place, key: key).old.appendingPathExtension("json")
        let before = try Data(contentsOf: old)
        store().write(draft("since"), at: place, key: key)
        try before.write(to: old)
        #expect(store().read(at: place, key: key).draft?.text == "since")
        store().write(draft("since"), at: place, key: key)
        store().write(work, of: Data("since".utf8), at: place, key: key)
        #expect(store().names().count == 3 && store().names().allSatisfy { $0.contains("/") })
        #expect(store().read(at: place, key: key).draft?.text == "since")
        try earlier(node(2), "from before", picture: true)
        store().remove(at: node(2), key: key)
        #expect(store().read(at: node(2), key: key).isAbsent && store().removePicture(at: node(2), key: key) && store().names().count == 3)
    }

    /* Fails if an end leaves an earlier version's draft of a file this phone lists there, or takes one of another folder. */
    @Test func anEndTakesWhatAnEarlierVersionKeptOfTheFilesItIsGiven() throws {
        try earlier(place, "theirs", picture: true)
        try earlier(elsewhere, "another folder's")
        // Never listed here: the one there is no finding, until its 30 days are over.
        try earlier(node(3), "never listed")
        let listed = [node(9).nodeId, place.nodeId.uppercased()]
        #expect(store().removeWorkspace(place.workspaceId, userId: place.userId, files: { listed }, key: key))
        #expect(store().read(at: place, key: key).isAbsent && !store().holdsPicture(at: place, key: key))
        #expect(store().read(at: elsewhere, key: key).draft?.text == "another folder's")
        #expect(store().names().count == 2)
    }

    @Test func theRestoreFollowsTheVersionTheTextStartedFrom() {
        let mine = draft("mine")
        #expect(DraftRules.offer(mine, openedVersionId: Self.base, openedText: "theirs") == .current)
        #expect(DraftRules.offer(mine, openedVersionId: "1c2d3e4f-5a6b-4c7d-8e9f-a0b1c2d3e4f5", openedText: "theirs") == .stale)
        #expect(DraftRules.offer(mine, openedVersionId: nil, openedText: "theirs") == .stale)
        #expect(DraftRules.offer(mine, openedVersionId: "1c2d3e4f-5a6b-4c7d-8e9f-a0b1c2d3e4f5", openedText: "mine") == .same)
    }

    @Test func aTurnWritesOnlyEditableAnsweredTextAndAsksForARemovalAtTheBaseline() {
        #expect(DraftRules.step(editable: false, offering: false, unread: false, startedFrom: Self.base, atBaseline: false) == .none)
        #expect(DraftRules.step(editable: true, offering: true, unread: false, startedFrom: Self.base, atBaseline: false) == .none)
        // A lookup that couldn't answer: nothing is written over the draft it may have missed.
        #expect(DraftRules.step(editable: true, offering: false, unread: true, startedFrom: Self.base, atBaseline: false) == .none)
        #expect(DraftRules.step(editable: true, offering: false, unread: false, startedFrom: nil, atBaseline: false) == .none)
        #expect(DraftRules.step(editable: true, offering: false, unread: false, startedFrom: Self.base, atBaseline: true) == .remove)
        #expect(DraftRules.step(editable: true, offering: false, unread: false, startedFrom: Self.base, atBaseline: false) == .write)
    }

    /*
     * The text is undone back to what it was while its save is out, and the app locks. Fails if a write turn takes it for the file's
     * own text and drops the draft (the server may have the version in between), if the lock doesn't wait for the answer, if it waits
     * for ever for one that never comes, or if a draft stays once the file is known to hold the text.
     */
    @Test func aTextUndoneWhileItsSaveIsOutIsKeptAndTheLockWaitsForAWhile() {
        let start = ContinuousClock.now
        var save = SaveUnderWay()
        var rest = save.holds(now: start)
        #expect(save.atBaseline("mine", "mine") && rest == nil)

        save.began(over: true)
        #expect(!save.atBaseline("mine", "mine"))
        rest = save.holds(now: start)
        #expect(rest == SaveUnderWay.patience)
        rest = save.holds(now: start + .seconds(4))
        #expect(rest == SaveUnderWay.patience - .seconds(4))
        rest = save.holds(now: start + SaveUnderWay.patience)
        #expect(rest == nil)
        // It failed without saying whether it landed: the text is still kept, and nothing waits any more.
        var asked = save.settled()
        rest = save.holds(now: start)
        #expect(asked && save.unsure && rest == nil)
        #expect(!save.atBaseline("mine", "mine"))

        // The next one lands: weighed against the text it sent again. The lock didn't ask for it, and isn't told.
        save.began(over: true)
        save.known()
        #expect(save.atBaseline("sent", "sent") && !save.atBaseline("mine", "sent"))
        asked = save.settled()
        #expect(!asked)

        // A copy goes elsewhere: the file keeps the text it had, and the lock waits all the same.
        save.began(over: false)
        rest = save.holds(now: start)
        #expect(save.atBaseline("mine", "mine") && rest != nil)
    }

    @Test @MainActor func aRemovalDecidesAfterTheWritesBeforeItAndAnUntouchedSessionRemovesNothing() async {
        var removed = 0
        let untouched = DraftSession()
        untouched.remove { removed += 1 }
        await DraftLane.settled()
        #expect(removed == 0)
        // A write still landing when the text went back to its baseline: the removal asked after it goes.
        let typing = DraftSession()
        typing.write({
            try? await Task.sleep(for: .milliseconds(100))
            return true
        })
        typing.remove { removed += 1 }
        await DraftLane.settled()
        #expect(removed == 1)
        #expect(!typing.owns)
    }

    @Test func aLookupThatCantGetTheLockIsNoAnswerNeverNone() throws {
        store().write(draft("unread"), at: place, key: key)
        var answer = DraftLookup.absent
        var busy = store()
        busy.activity = .expired
        // Another process holds the lock: no answer, and the draft is still there.
        FileLock.withLock(folder.path + ".lock") { answer = busy.read(at: place, key: key) }
        if case .unavailable = answer {} else { Issue.record("expected unavailable, got \(answer)") }
        #expect(store().read(at: place, key: key).draft?.text == "unread")
        #expect(store().read(at: node(9), key: key).isAbsent)
    }

    @Test func textRestoredFromAnotherVersionNeverWearsTheReadVersionsCleanMark() {
        // Verified (no mark) as read: Couldn't check once the text is another version's.
        #expect(TextEditing.headerProvenance(nil, contentKnown: false) == .unchecked)
        // A mark the row already has stands.
        #expect(TextEditing.headerProvenance(.resealed(.you), contentKnown: false) == .resealed(.you))
        #expect(TextEditing.headerProvenance(.unknownSigner(signerId: nil), contentKnown: false) == .unknownSigner(signerId: nil))
        #expect(TextEditing.headerProvenance(nil, contentKnown: true) == nil)
    }

    @Test @MainActor func aWipeBetweenAnEditorsOpenAndItsFlushKeepsNothingItWrites() {
        let (session, ends) = (DraftSession(), FamilyEnds())
        session.opened(store(), ends: ends)
        // Another account signed in from the Files sheet while the app was away: the account's drafts wiped.
        DraftStore(folder: folder).wipe()
        // The editor's next turn (a flush as the app comes back) asks under the generation it opened with, though its file is read again.
        ends.post([place.workspaceId], of: place.userId)
        session.opened(store(), ends: ends)
        #expect(session.ends == 0, "a family that ended since would keep it open")
        #expect(!store().write(draft("the last account's text"), at: place, key: key, asked: session.generation!))
        #expect(store().count == 0)
        // A new editor, opened after the wipe, writes.
        let next = DraftSession()
        next.opened(store(), ends: ends)
        #expect(next.ends == 1)
        #expect(DraftSession().generation == nil)
        #expect(store().write(draft("this account's"), at: place, key: key, asked: next.generation!))
    }

    @Test func aWipeThatNeverGetsTheLockStillVoidsAWriteAlreadyUnderWay() {
        var writing = store()
        let folder = folder
        // The wipe comes from another process while this writer holds the lock, and times out on it.
        writing.meanwhile = {
            var wiping = DraftStore(folder: folder)
            wiping.activity = .expired
            wiping.wipe()
        }
        #expect(!writing.write(draft("before the sign-out"), at: place, key: key))
        #expect(store().count == 0)
    }

    @Test func aCopyOfARestoredDraftFromAnotherVersionIsReSealedNeverVouchedFor() throws {
        let verified = SaveSource.file(metadata: .verified, version: .verified, fromLink: false, sent: [:])
        let vouched = try SaveRuns.signing(.from([verified]))
        let restored = try SaveRuns.signing(.from([TextEditing.contentUnknown(verified)]))
        let unchecked = try SaveRuns.signing(.from([.file(metadata: .verified, version: .unchecked, fromLink: false, sent: [:])]))
        #expect(restored.version != vouched.version)
        #expect(restored.version == unchecked.version)
        // The name record still checks: only the content is unknown.
        #expect(restored.metadata == vouched.metadata)
    }

    @Test @MainActor func aRemovalAskedForAfterAWriteRunsAfterIt() async {
        var order: [String] = []
        DraftLane.enqueue {
            try? await Task.sleep(for: .milliseconds(100))
            order.append("write")
        }
        DraftLane.enqueue { order.append("remove") }
        await DraftLane.settled()
        #expect(order == ["write", "remove"])
    }

    @Test @MainActor func aBurstOfTypingIsOneWriteAndFlushWritesAtOnce() async throws {
        let timer = DraftTimer(delay: .milliseconds(600))
        var turns = 0
        // A burst: every change rides on the turn the first one scheduled.
        for _ in 0..<5 { timer.changed { turns += 1 } }
        #expect(turns == 0)
        #expect(timer.scheduled)
        // Waited for, not timed: other suites can hold the main actor for seconds.
        for _ in 0..<200 where turns == 0 { try await Task.sleep(for: .milliseconds(50)) }
        #expect(turns == 1)
        timer.changed { turns += 1 }
        timer.flush { turns += 1 }
        #expect(turns == 2)
        // The flush took the pending turn with it.
        #expect(!timer.scheduled)
        try await Task.sleep(for: .milliseconds(1_200))
        #expect(turns == 2)
    }

    @Test func saysTheTimeTodayAndTheDateOnAnotherDay() {
        let utc = TimeZone(identifier: "UTC")!
        let locale = Locale(identifier: "en_US")
        let at = UInt64(Date(timeIntervalSince1970: 1_763_648_040).timeIntervalSince1970 * 1000) // 2025-11-20 14:14 UTC
        let sameDay = Date(timeIntervalSince1970: 1_763_660_000)
        let nextDay = Date(timeIntervalSince1970: 1_763_740_000)
        #expect(DraftRules.when(at, now: sameDay, locale: locale, timeZone: utc).replacingOccurrences(of: "\u{202F}", with: " ") == "2:14 PM")
        #expect(DraftRules.when(at, now: nextDay, locale: locale, timeZone: utc).replacingOccurrences(of: "\u{202F}", with: " ") == "Nov 20, 2:14 PM")
    }
}
