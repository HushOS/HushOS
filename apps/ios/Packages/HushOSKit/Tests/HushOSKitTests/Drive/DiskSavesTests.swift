import Foundation
import HushOSCore
import os
@testable import HushOSKit
import Testing

/*
 * Saves made in Finder and in Files, against a drive that keeps versions as the server does: what someone else does meanwhile,
 * and answers that never come.
 */
@Suite struct DiskSavesTests {
    let drive = MadeUpDrive()
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("disk-saves-\(UUID().uuidString)", isDirectory: true)

    init() throws { try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true) }

    private var journal: DiskJournal { DiskJournal(file: folder.appendingPathComponent("journal.json")) }

    private func saver() -> DiskSaver<MadeUpDrive> { DiskSaver(drive: drive, journal: journal, device: "Mac", day: "2026-12-04") }

    private func contents(_ text: String) throws -> DiskContents {
        let file = folder.appendingPathComponent(UUID().uuidString)
        try Data(text.utf8).write(to: file)
        return DiskContents(file: file, mime: nil, thumbnail: nil)
    }

    @Test func aSaveIsTheFilesNextVersion() async throws {
        let file = await drive.put("Budget.txt", "one")
        guard case .saved(let saved, true) = try await saver().save("f1", contents("two"), base: file, name: "Budget.txt", in: "top") else { Issue.record("not saved"); return }
        #expect(saved.id == "f1")
        #expect(await drive.texts() == ["Budget.txt": "two"])
    }

    @Test func someoneElsesSaveIsNeverReplaced() async throws {
        let base = await drive.put("Budget.txt", "one")
        // This process still holds the first version's row: the server alone knows of theirs.
        _ = try await drive.held("f1")
        await drive.save("f1", "theirs")
        guard case .keptBoth(let theirs, let copy, true) = try await saver().save("f1", contents("mine"), base: base, name: "Budget.txt", in: "top") else { Issue.record("not both"); return }
        #expect(theirs.id == "f1")
        #expect(copy.name == "Budget (conflicted copy, Mac 2026-12-04).txt")
        #expect(await drive.texts() == ["Budget.txt": "theirs", "Budget (conflicted copy, Mac 2026-12-04).txt": "mine"])
    }

    /* Theirs lands while ours is on its way up: the server refuses ours, and both are kept. */
    @Test func aSaveThatLosesTheRaceGoesBesideTheirs() async throws {
        let base = await drive.put("Budget.txt", "one")
        await drive.beforeNext { await $0.save("f1", "theirs") }
        guard case .keptBoth = try await saver().save("f1", contents("mine"), base: base, name: "Budget.txt", in: "top") else { Issue.record("not both"); return }
        #expect(await drive.texts().values.sorted() == ["mine", "theirs"])
    }

    /* The save arrived and its answer didn't. Asked again, with more typed since: one file, with the newest text. */
    @Test func aSaveWhoseAnswerWasLostIsNoConflict() async throws {
        let base = await drive.put("Budget.txt", "one")
        await drive.loseNextAnswer()
        await #expect(throws: DriveAPIError.self) { try await saver().save("f1", contents("two"), base: base, name: "Budget.txt", in: "top") }
        // Another process by now, with only the journal to go by.
        guard case .saved = try await saver().save("f1", contents("two and more"), base: base, name: "Budget.txt", in: "top") else { Issue.record("not saved"); return }
        #expect(await drive.texts() == ["Budget.txt": "two and more"])
    }

    /* Someone saved over it before its answer came: what is on disk is the older, and the disk has to be told. */
    @Test func aSaveOvertakenBeforeItsAnswerIsNotTheNewest() async throws {
        let base = await drive.put("Budget.txt", "one")
        await drive.afterNext { await $0.save("f1", "theirs") }
        guard case .saved(_, current: false) = try await saver().save("f1", contents("mine"), base: base, name: "Budget.txt", in: "top") else { Issue.record("taken for the newest"); return }
        #expect(await drive.texts() == ["Budget.txt": "theirs"])
        await drive.afterNext { await $0.save("f2", "theirs") }
        #expect(try await saver().add("template", contents("mine"), name: "New.txt", in: "top").mine == false)
    }

    /*
     * A version this device once published, and somebody went back to: theirs. The save that made it was answered long ago, so
     * it is no save that waits for its answer.
     */
    @Test func anAnsweredSaveGivesNoLeaveLater() async throws {
        let first = await drive.put("Budget.txt", "one")
        guard case .saved(let saved, true) = try await saver().save("f1", contents("two"), base: first, name: "Budget.txt", in: "top") else { Issue.record("not saved"); return }
        let second = try #require(saved.node.currentVersion?.id)
        // Back to the first, read by this device, then to the second again by somebody else.
        await drive.goBack("f1", to: second, "two")
        guard case .keptBoth = try await saver().save("f1", contents("mine"), base: first, name: "Budget.txt", in: "top") else { Issue.record("replaced what they went back to"); return }
        #expect(await drive.texts().values.sorted() == ["mine", "two"])
    }

    /* Two conflicts from one version are two copies: the second is never written over the first. */
    @Test func aSecondConflictIsASecondCopy() async throws {
        let base = await drive.put("Budget.txt", "one")
        await drive.save("f1", "theirs")
        _ = try await saver().save("f1", contents("mine"), base: base, name: "Budget.txt", in: "top")
        _ = try await saver().save("f1", contents("mine too"), base: base, name: "Budget.txt", in: "top")
        #expect(await drive.texts().values.sorted() == ["mine", "mine too", "theirs"])
    }

    /* The save is there and its answer was lost, and the account is full: nothing more is sent for it. */
    @Test func aSaveAskedAgainUnchangedIsntSentAgain() async throws {
        let base = await drive.put("Budget.txt", "one")
        let two = try contents("two"), new = try contents("new")
        await drive.loseNextAnswer()
        await #expect(throws: DriveAPIError.self) { try await saver().save("f1", two, base: base, name: "Budget.txt", in: "top") }
        await drive.loseNextAnswer()
        await #expect(throws: DriveAPIError.self) { try await saver().add("template", new, name: "New.txt", in: "top") }
        await drive.fill()
        guard case .saved(_, true) = try await saver().save("f1", two, base: base, name: "Budget.txt", in: "top") else { Issue.record("not saved"); return }
        #expect(try await saver().add("template", new, name: "New.txt", in: "top").mine)
        #expect(await drive.texts() == ["Budget.txt": "two", "New.txt": "new"])
    }

    /* As long as the old one, and with its date (a copy put back from a backup): other bytes all the same. */
    @Test func otherBytesOfTheSameSizeAndDateAreSent() async throws {
        let base = await drive.put("Budget.txt", "one")
        let first = try contents("two"), second = try contents("six")
        let date = Date(timeIntervalSince1970: 1_700_000_000)
        for one in [first, second] { try FileManager.default.setAttributes([.modificationDate: date], ofItemAtPath: one.file.path) }
        await drive.loseNextAnswer()
        await #expect(throws: DriveAPIError.self) { try await saver().save("f1", first, base: base, name: "Budget.txt", in: "top") }
        _ = try await saver().save("f1", second, base: base, name: "Budget.txt", in: "top")
        #expect(await drive.texts() == ["Budget.txt": "six"])
    }

    /* The extension stopped between its answer and the system's hearing it: the same save again is the one that is there. */
    @Test func anAnswerTheSystemNeverHeardIsGivenAgain() async throws {
        let base = await drive.put("Budget.txt", "one")
        let two = try contents("two")
        _ = try await saver().save("f1", two, base: base, name: "Budget.txt", in: "top")
        guard case .saved(_, true) = try await saver().save("f1", two, base: base, name: "Budget.txt", in: "top") else { Issue.record("a copy of itself"); return }
        #expect(await drive.count == 1)
    }

    /* Renamed and edited at once, over a file somebody saved meanwhile: the copy has the new name, and theirs keeps its own. */
    @Test func aConflictLeavesTheirNameAlone() async throws {
        let base = await drive.put("Budget.txt", "one")
        await drive.save("f1", "theirs")
        guard case .keptBoth(let theirs, let copy, _) = try await saver().save("f1", contents("mine"), base: base, name: "Budget.csv", in: "top") else { Issue.record("not both"); return }
        #expect(theirs.name == "Budget.txt")
        #expect(copy.name == "Budget (conflicted copy, Mac 2026-12-04).csv")
    }

    @Test func aNewFileMovedBeforeItsAnswerCameIsMadeOnce() async throws {
        await drive.make("other")
        await drive.loseNextAnswer()
        await #expect(throws: DriveAPIError.self) { try await saver().add("template", contents("one"), name: "New.txt", in: "top") }
        await drive.move("f1", to: "other")
        #expect(try await saver().add("template", contents("one"), name: "New.txt", in: "top").file.id == "f1")
        #expect(await drive.count == 1)
    }

    /* This device's lost save, then theirs, then a copy; whoever goes back to the lost one later isn't gone over. */
    @Test func aConflictAnswersWhatWasSentBefore() async throws {
        let base = await drive.put("Budget.txt", "one")
        await drive.loseNextAnswer()
        await #expect(throws: DriveAPIError.self) { try await saver().save("f1", contents("two"), base: base, name: "Budget.txt", in: "top") }
        let lost = try #require(try await drive.now("f1")?.node.currentVersion?.id)
        await drive.save("f1", "theirs")
        guard case .keptBoth = try await saver().save("f1", contents("two"), base: base, name: "Budget.txt", in: "top") else { Issue.record("not both"); return }
        await drive.goBack("f1", to: lost, "two, gone back to")
        guard case .keptBoth = try await saver().save("f1", contents("mine"), base: base, name: "Budget.txt", in: "top") else { Issue.record("went over it"); return }
        #expect(await drive.texts()["Budget.txt"] == "two, gone back to")
    }

    /* A copy somebody saved over before its answer came isn't what is on disk either. */
    @Test func aCopyOvertakenBeforeItsAnswerIsNotTheNewest() async throws {
        await drive.loseNextAnswer()
        await #expect(throws: DriveAPIError.self) { try await saver().add("template", contents("one"), name: "New.txt", in: "top") }
        await drive.save("f1", "theirs")
        await drive.afterNext { await $0.save("f2", "theirs too") }
        #expect(try await saver().add("template", contents("mine"), name: "New.txt", in: "top").mine == false)
    }

    /* The app signed out while the extension was writing: what it wrote goes again. */
    @Test func aWriteThatOutlivesItsAccountIsTakenAway() {
        let file = folder.appendingPathComponent("late.json")
        DiskRefusals(file: file, writes: { write in write(); return false }).note("a", name: "Film.mov", folder: "top", why: "No room.")
        #expect(!FileManager.default.fileExists(atPath: file.path))
    }

    @Test func nothingIsWrittenForAnAccountThatLeft() {
        let file = folder.appendingPathComponent("late.json")
        DiskRefusals(file: file, writes: { _ in true }).note("a", name: "Film.mov", folder: "top", why: "No room.")
        DiskJournal(file: file, writes: { _ in true }).sent("a", from: "v1", version: "v2")
        #expect(!FileManager.default.fileExists(atPath: file.path))
    }

    @Test func aSaveWithoutAKnownVersionReplacesNothing() async throws {
        await drive.put("Budget.txt", "theirs")
        guard case .keptBoth = try await saver().save("f1", contents("mine"), base: nil, name: "Budget.txt", in: "top") else { Issue.record("not both"); return }
        #expect(await drive.texts().values.sorted() == ["mine", "theirs"])
    }

    @Test func aFileDeletedWhileItWasEditedIsAFileAgain() async throws {
        let base = await drive.put("Budget.txt", "one")
        await drive.trash("f1")
        guard case .savedAnew(let file, true) = try await saver().save("f1", contents("mine"), base: base, name: "Budget.txt", in: "top") else { Issue.record("not anew"); return }
        #expect(file.id != "f1")
        #expect(await drive.texts() == ["Budget.txt": "mine"])
    }

    /*
     * What is new and waits can't be noted, as the phone is full, or the note can't be read. Fails if that is taken for nothing
     * waiting, if another file that was noted or saved since makes the list whole again, or if a list nobody can read is one
     * for good.
     */
    @Test func aListThatMissesSomethingIsNoEmptyOne() throws {
        let file = folder.appendingPathComponent("unsent.json")
        let unsent = DiskUnsent(file: file)
        #expect(unsent.read() == [])
        // Written, and not there afterwards.
        DiskUnsent(file: file, writes: { write in write(); try? Data("[".utf8).write(to: file); return true }).note("a", name: "Trip", folder: "top")
        #expect(unsent.read() == nil)
        unsent.sent("b")
        unsent.gone([])
        #expect(unsent.read() == nil)
        let tomorrow = Date().addingTimeInterval(25 * 3600)
        #expect(unsent.read(now: tomorrow) == [])
        // Begun again with something else, it still misses the first, also once that is sent.
        unsent.note("d", name: "Notes", folder: "top")
        #expect(unsent.read() == nil)
        #expect(unsent.read(now: tomorrow) == [.init(id: "d", name: "Notes", folder: "top")])
        unsent.sent("d")
        #expect(unsent.read() == nil)
        #expect(unsent.read(now: tomorrow) == [])
        try FileManager.default.removeItem(at: file)
        unsent.note("a", name: "Trip", folder: "top")
        unsent.note("a", name: "Paris", folder: "top")
        #expect(unsent.read() == [.init(id: "a", name: "Paris", folder: "top")])
        // The phone is full: the list from before is still there, and only emptying it takes no room.
        let full = OSAllocatedUnfairLock(initialState: true)
        DiskUnsent(file: file, writes: { write in if !full.withLock({ let was = $0; $0 = false; return was }) { write() }; return true }).note("b", name: "Day 1", folder: "top")
        #expect(unsent.read() == nil)
        unsent.note("a", name: "Paris", folder: "top")
        // Another account's by now, or nobody's.
        DiskUnsent(file: file, writes: { write in write(); return false }).note("c", name: "Late", folder: "top")
        #expect(!FileManager.default.fileExists(atPath: file.path))
    }

    /* More waits than is noted. Fails if the location could go once those that were noted are sent. */
    @Test func aFullListSaysThatItMissesSomething() {
        let unsent = DiskUnsent(file: folder.appendingPathComponent("unsent.json"))
        for number in 1 ... DiskUnsent.most { unsent.note("\(number)", name: "\(number)", folder: "top") }
        #expect(unsent.read()?.count == DiskUnsent.most)
        unsent.note("more", name: "more", folder: "top")
        for number in 1 ... DiskUnsent.most { unsent.sent("\(number)") }
        #expect(unsent.read() == nil)
        #expect(unsent.read(now: Date().addingTimeInterval(25 * 3600)) == [])
    }

    /* Its folder went with it: at the top, beside what has the name there. */
    @Test func aFileWhoseFolderWasDeletedGoesToTheTop() async throws {
        await drive.put("Budget.txt", "another")
        let base = await drive.put("Budget.txt", "one", in: "gone")
        await drive.trash("f2")
        await drive.drop("gone")
        guard case .savedAnew = try await saver().save("f2", contents("mine"), base: base, name: "Budget.txt", in: "gone") else { Issue.record("not anew"); return }
        #expect(await drive.texts() == ["Budget.txt": "another", "Budget (2).txt": "mine"])
    }

    @Test func aFileMovedWhileItWasEditedIsSavedWhereItIs() async throws {
        let base = await drive.put("Budget.txt", "one")
        _ = try await drive.held("f1")
        await drive.make("other")
        await drive.move("f1", to: "other")
        guard case .saved(let file, true) = try await saver().save("f1", contents("mine"), base: base, name: "Budget.txt", in: "top") else { Issue.record("not saved"); return }
        #expect(file.node.parentId == "other")
        #expect(await drive.texts() == ["Budget.txt": "mine"])
    }

    @Test func aNewFileWhoseAnswerWasLostIsMadeOnce() async throws {
        await drive.loseNextAnswer()
        await #expect(throws: DriveAPIError.self) { try await saver().add("template", contents("one"), name: "New.txt", in: "top") }
        _ = try await saver().add("template", contents("one"), name: "New.txt", in: "top")
        #expect(await drive.texts() == ["New.txt": "one"])
        #expect(await drive.count == 1)
    }

    /* The copy of a conflict is made once too, however often the system asks for the save. */
    @Test func aKeptCopyWhoseAnswerWasLostIsMadeOnce() async throws {
        let base = await drive.put("Budget.txt", "one")
        await drive.save("f1", "theirs")
        await drive.loseNextAnswer()
        await #expect(throws: DriveAPIError.self) { try await saver().save("f1", contents("mine"), base: base, name: "Budget.txt", in: "top") }
        guard case .keptBoth = try await saver().save("f1", contents("mine"), base: base, name: "Budget.txt", in: "top") else { Issue.record("not both"); return }
        #expect(await drive.count == 2)
    }

    /* With the journal gone, at worst there is one file more: nothing anyone saved is lost. */
    @Test func withoutTheJournalNothingIsLost() async throws {
        let base = await drive.put("Budget.txt", "one")
        await drive.loseNextAnswer()
        await #expect(throws: DriveAPIError.self) { try await saver().save("f1", contents("two"), base: base, name: "Budget.txt", in: "top") }
        try FileManager.default.removeItem(at: folder.appendingPathComponent("journal.json"))
        _ = try await saver().save("f1", contents("three"), base: base, name: "Budget.txt", in: "top")
        #expect(await drive.texts().values.sorted() == ["three", "two"])
    }

    /*
     * The server leaves the version out of its answer to a rename or a move. Taken as it came, the file had no contents, and the
     * next save from disk seemed to start from nothing: a copy for every save (seen on a Mac, 2026-12-04).
     */
    @Test func aRenamedFileKeepsItsVersion() async throws {
        await drive.put("Budget.txt", "one")
        let before = try #require(await drive.held("f1")).node
        let answer = NodeView(id: "f1", workspaceId: "w", parentId: "top", kind: "file", keyEpoch: 1, parentKeyEpoch: 1, keyEnvelope: "", metadataVersion: 2,
                              metadataEnvelope: "", currentVersion: nil, trashedAt: nil, changeSeq: 2, createdAt: "", updatedAt: "")
        #expect(answer.keeping(before.currentVersion).currentVersion?.id == "v1")
        // An answer that names one is the newer word.
        let named = before.keeping(VersionView(id: "older", objectId: "o", contentKeyEnvelope: "", status: "ready", contentSuite: 3, chunkCount: 1, contentNonce: "",
                                               plaintextSize: nil, ciphertextSize: "0", readyAt: nil))
        #expect(named.currentVersion?.id == "v1")
    }

    @Test func whatCantBeSavedIsListedOnceAndUntilItIs() {
        let refusals = DiskRefusals(file: folder.appendingPathComponent("refusals.json"))
        refusals.note("a", name: "Film.mov", folder: "top", why: "No room.")
        refusals.note("a", name: "Film.mov", folder: "top", why: "No room.")
        // Taken away and put back: the system gives it another id.
        refusals.note("b", name: "Film.mov", folder: "top", why: "No room.")
        refusals.note("c", name: "Film.mov", folder: "other", why: "No room.")
        #expect(refusals.read().map(\.id) == ["b", "c"])
        refusals.note("b", name: "Film.mov", folder: "top", why: nil)
        #expect(refusals.read().map(\.id) == ["c"])
        // The same name at the top of a family's location is another file.
        refusals.note("d", name: "Film.mov", folder: "top", why: "No room.")
        refusals.note("e", name: "Film.mov", folder: "top", why: "Read only.", family: "lindqvist")
        #expect(refusals.read().map(\.id) == ["c", "d", "e"])
    }

    @Test func offlineNothingIsDecided() async throws {
        let base = await drive.put("Budget.txt", "one")
        await drive.goOffline()
        await #expect(throws: DriveAPIError.self) { try await saver().save("f1", contents("two"), base: base, name: "Budget.txt", in: "top") }
        await drive.goOnline()
        guard case .saved = try await saver().save("f1", contents("two"), base: base, name: "Budget.txt", in: "top") else { Issue.record("not saved"); return }
        #expect(await drive.count == 1)
    }
}

/* Versions, folders and answers as the server's; `held` is what one process remembers of them. */
actor MadeUpDrive: DiskDrive {
    private struct File { var name: String; var folder: String; var version: String; var text: String; var trashed = false }
    private var files: [String: File] = [:]
    private var folders: Set<String> = ["top"]
    private var remembered: [String: Opened] = [:]
    private var made = 0
    private var loses = false
    private var offline = false
    private var full = false
    private var before: (@Sendable (MadeUpDrive) async -> Void)?
    private var after: (@Sendable (MadeUpDrive) async -> Void)?

    @discardableResult
    func put(_ name: String, _ text: String, in folder: String = "top") -> String {
        folders.insert(folder)
        made += 1
        files["f\(files.count + 1)"] = File(name: name, folder: folder, version: "v\(made)", text: text)
        return "v\(made)"
    }

    func save(_ id: String, _ text: String) { made += 1; files[id]?.version = "v\(made)"; files[id]?.text = text }
    func trash(_ id: String) { files[id]?.trashed = true }
    func make(_ folder: String) { folders.insert(folder) }
    func drop(_ folder: String) { folders.remove(folder) }
    func move(_ id: String, to folder: String) { files[id]?.folder = folder }
    func loseNextAnswer() { loses = true }
    func goOffline() { offline = true }
    func goOnline() { offline = false }
    func fill() { full = true }
    func afterNext(_ body: @escaping @Sendable (MadeUpDrive) async -> Void) { after = body }
    func goBack(_ id: String, to version: String, _ text: String) { files[id]?.version = version; files[id]?.text = text }
    func beforeNext(_ body: @escaping @Sendable (MadeUpDrive) async -> Void) { before = body }
    var count: Int { files.values.count { !$0.trashed } }
    func texts() -> [String: String] { Dictionary(files.values.filter { !$0.trashed }.map { ($0.name, $0.text) }, uniquingKeysWith: { $0 + "|" + $1 }) }

    private func row(_ id: String) -> Opened? {
        guard let file = files[id], !file.trashed, folders.contains(file.folder) else { return nil }
        let version = VersionView(id: file.version, objectId: "o", contentKeyEnvelope: "", status: "ready", contentSuite: 3, chunkCount: 1, contentNonce: "",
                                  plaintextSize: nil, ciphertextSize: "0", readyAt: nil)
        let node = NodeView(id: id, workspaceId: "w", parentId: file.folder, kind: "file", keyEpoch: 1, parentKeyEpoch: 1, keyEnvelope: "", metadataVersion: 1,
                        metadataEnvelope: "", currentVersion: version, trashedAt: nil, changeSeq: 1, createdAt: "", updatedAt: "")
        return Opened(node: node, metadata: NodeMetadata(name: file.name, mime: nil, size: nil, modified: nil, attributes: [:]), nodeKey: nil)
    }

    private func reach() throws { if offline { throw DriveAPIError.transport("offline") } }

    func held(_ id: String) throws -> Opened? {
        if let row = remembered[id] { return row }
        try reach()
        remembered[id] = row(id)
        return remembered[id]
    }

    func now(_ id: String) throws -> Opened? {
        try reach()
        remembered[id] = row(id)
        return remembered[id]
    }

    func list(_ folderId: String) throws -> [Opened]? {
        try reach()
        guard folders.contains(folderId) else { return nil }
        return files.keys.compactMap(row).filter { $0.node.parentId == folderId }
    }

    func top() -> String { "top" }
    func now(_ id: String, after position: Int) throws -> Opened? { try now(id) }
    func position() -> Int { made }

    func publish(_ contents: DiskContents, over file: Opened, expected: String, sent: @escaping @Sendable (String) -> Void) async throws -> DiskLanded {
        try reach()
        if full { throw DriveAPIError.server(507, "full") }
        if let before { self.before = nil; await before(self) }
        guard let there = files[file.id], !there.trashed, there.version == expected, there.folder == file.node.parentId else { throw DriveAPIError.stale("stale") }
        made += 1
        let version = "v\(made)"
        sent(version)
        files[file.id]?.version = version
        files[file.id]?.text = try String(contentsOf: contents.file, encoding: .utf8)
        return try await answer(file.id, version)
    }

    func add(_ contents: DiskContents, name: String, in parentId: String, sent: @escaping @Sendable (String, String) -> Void) async throws -> DiskLanded {
        try reach()
        if full { throw DriveAPIError.server(507, "full") }
        let version = put(name, try String(contentsOf: contents.file, encoding: .utf8), in: parentId)
        let id = "f\(files.count)"
        sent(id, version)
        return try await answer(id, version)
    }

    /* As the server answers a completion: the file as it is by then. */
    private func answer(_ id: String, _ version: String) async throws -> DiskLanded {
        if loses { loses = false; throw DriveAPIError.transport("no answer") }
        if let after { self.after = nil; await after(self) }
        remembered[id] = row(id)
        return (remembered[id]!, remembered[id]?.node.currentVersion?.id == version)
    }
}
