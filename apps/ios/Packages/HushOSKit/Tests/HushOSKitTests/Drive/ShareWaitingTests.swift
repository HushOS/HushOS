import Foundation
import Testing
@testable import HushOSKit

/* What Save to HushOS leaves for the app while App lock is on: files somebody was told are saved, lying readable until they are taken in. */
@MainActor @Suite final class ShareWaitingTests {
    let base = AppGroup.temporary.appendingPathComponent("waiting-\(UUID().uuidString)", isDirectory: true)
    let alice = AccountOwner(userId: "alice", origin: "https://drive.test"), bob = AccountOwner(userId: "bob", origin: "https://drive.test")
    private var root: URL { base.appendingPathComponent(ShareWaiting.folderName, isDirectory: true) }
    private var staging: URL { base.appendingPathComponent("staging", isDirectory: true) }

    init() throws { try FileManager.default.createDirectory(at: staging, withIntermediateDirectories: true) }
    deinit { try? FileManager.default.removeItem(at: base) }

    private func shared(_ name: String) throws -> ShareWaiting.File {
        let copy = staging.appendingPathComponent(UUID().uuidString)
        try Data("of \(name)".utf8).write(to: copy)
        return .init(name: name, mime: nil, copy: copy)
    }
    private func leave(_ names: [String], of owner: AccountOwner, at time: TimeInterval = 0) throws {
        try ShareWaiting.leave(names.map(shared), of: owner, in: root, now: Date(timeIntervalSince1970: time)) { true }
    }
    private func left(in folder: URL) -> [String] { ((try? FileManager.default.subpathsOfDirectory(atPath: folder.path)) ?? []).sorted() }

    /*
     * Fails if a file is lost or given twice, if another account's reaches this drive, or if anything readable stays: with the
     * sheet once it was handed over, or here once all is taken in.
     */
    @Test func whatWasSharedIsTakenInOnceAndIsGone() async throws {
        try leave(["c.pdf"], of: alice, at: 2)
        try leave(["a.pdf", "b.pdf"], of: alice, at: 1)
        try leave(["theirs.pdf"], of: bob)
        #expect(left(in: staging).isEmpty)
        #expect(ShareWaiting.count(of: alice, in: root) == 3)
        var got: [String] = []
        // The queue may have copied it, where it couldn't move it.
        let said = await ShareWaiting.take(for: alice, in: root, temporary: base) { file, copy in
            got.append("\(file.name): \((try? String(contentsOf: copy, encoding: .utf8)) ?? "")")
            return true
        }
        #expect(!left(in: base).contains { $0.hasPrefix("save-") }, "no other copy lies about")
        #expect(got == ["a.pdf: of a.pdf", "b.pdf: of b.pdf", "c.pdf: of c.pdf"])
        #expect(said == .init(taken: 3))
        #expect(left(in: root).isEmpty && ShareWaiting.count(of: alice, in: root) == 0)
    }

    /* Fails if a file the queue couldn't take goes with those it took, or one it has comes again. */
    @Test func whatCantBeTakenStays() async throws {
        try leave(["a.pdf", "b.pdf", "c.pdf"], of: alice)
        var room = 1, ids: [UUID] = []
        func take() async -> [String] {
            var got: [String] = []
            _ = await ShareWaiting.take(for: alice, in: root, temporary: base) { file, copy in
                ids.append(file.id)
                guard room > 0 else { return false }
                room -= 1
                try? FileManager.default.removeItem(at: copy)
                got.append(file.name)
                return true
            }
            return got
        }
        #expect(await take() == ["a.pdf"])
        #expect(ShareWaiting.count(of: alice, in: root) == 2)
        #expect(!left(in: base).contains { $0.hasPrefix("save-") }, "no other copy lies about")
        room = 5
        #expect(await take() == ["b.pdf", "c.pdf"])
        #expect(ids.count == 4 && ids[1] == ids[2], "known again by its id: the queue may have it already")
    }

    /* The app ended right after the queue wrote a file down. Fails if that file comes a second time, another goes with it, or the last one's note stays. */
    @Test func whatTheQueueHasNeverComesAgain() throws {
        let files = try ["a.pdf", "b.pdf"].map(shared)
        try ShareWaiting.leave(files, of: alice, in: root) { true }
        ShareWaiting.drop([files[0].id], in: root)
        #expect(ShareWaiting.count(of: alice, in: root) == 1)
        ShareWaiting.sweep(in: root)
        #expect(ShareWaiting.count(of: alice, in: root) == 1)
        ShareWaiting.drop([files[1].id], in: root)
        ShareWaiting.sweep(in: root)
        #expect(left(in: root).isEmpty, "the note names them")
    }

    /* Fails if a document that is really a folder is said to be handed over: the queue can't send it. */
    @Test func aFolderIsNotTaken() throws {
        let copy = staging.appendingPathComponent("page.pages", isDirectory: true)
        try FileManager.default.createDirectory(at: copy, withIntermediateDirectories: true)
        #expect(throws: CocoaError.self) { try ShareWaiting.leave([.init(name: "page.pages", mime: nil, copy: copy)], of: alice, in: root) { true } }
        #expect(left(in: root).isEmpty)
    }

    /* An app shares a file that can't be written. Fails if what waits here can't be either, which would keep the weaker protection it came with. */
    @Test func whatWaitsKeepsNothingOfWhereItCameFrom() throws {
        let file = try shared("a.pdf")
        try FileManager.default.setAttributes([.posixPermissions: 0o444], ofItemAtPath: #require(file.copy).path)
        try ShareWaiting.leave([file], of: alice, in: root) { true }
        let kept = try #require(left(in: root).first { $0.hasSuffix(file.id.uuidString) })
        let here = root.appendingPathComponent(kept)
        #expect(try FileManager.default.attributesOfItem(atPath: here.path)[.posixPermissions] as? Int == 0o600)
        #expect(try String(contentsOf: here, encoding: .utf8) == "of a.pdf")
    }

    /* The file can't be deleted once the queue has it. Fails if it is handed over again, or counted at the sign-out, or if its name stays when it can go. */
    @Test func oneThatCantGoIsHandedOverOnce() async throws {
        let file = try shared("a.pdf")
        try ShareWaiting.leave([file], of: alice, in: root) { true }
        let place = root.appendingPathComponent(try #require(left(in: root).first { $0.hasSuffix(file.id.uuidString) })).deletingLastPathComponent()
        try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: place.path)
        var given = 0
        for _ in 0 ..< 2 { _ = await ShareWaiting.take(for: alice, in: root, temporary: base) { _, _ in given += 1; return true } }
        #expect(given == 1 && ShareWaiting.count(of: alice, in: root) == 0)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: place.path)
        // Nothing waits, so nothing is taken in: the look for it has to do.
        ShareWaiting.sweep(in: root)
        #expect(left(in: root).isEmpty)
    }

    /* Somebody else signs in, and shared nothing yet. Fails if the last one's readable files stay for want of any to take in, or their own go too. */
    @Test func anybodyElsesGoWithNoneToTakeIn() throws {
        try leave(["a.pdf"], of: bob)
        #expect(ShareWaiting.look(for: alice, in: root) == 0 && left(in: root).isEmpty)
        try leave(["b.pdf"], of: alice)
        #expect(ShareWaiting.look(for: alice, in: root) == 1)
    }

    /* Fails if one file that can't be read now keeps every later one waiting for good. */
    @Test func oneThatCantBeReadHoldsUpNoOther() async throws {
        let bad = try shared("bad.pdf")
        try ShareWaiting.leave([bad, shared("good.pdf")], of: alice, in: root) { true }
        let here = root.appendingPathComponent(try #require(left(in: root).first { $0.hasSuffix(bad.id.uuidString) }))
        try FileManager.default.setAttributes([.posixPermissions: 0o000], ofItemAtPath: here.path)
        var got: [String] = []
        let said = await ShareWaiting.take(for: alice, in: root, temporary: base) { file, _ in got.append(file.name); return true }
        #expect(got == ["good.pdf"] && said == .init(taken: 1, left: 1))
        #expect(FileManager.default.fileExists(atPath: here.path))
    }

    /* Fails if a link is taken for the file it leads to, which may be gone by the unlock: only the link would have been kept. */
    @Test func aLinkIsNotTaken() throws {
        let file = try #require(shared("a.pdf").copy), link = staging.appendingPathComponent("link")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: file)
        #expect(throws: CocoaError.self) { try ShareWaiting.leave([.init(name: "a.pdf", mime: nil, copy: link)], of: alice, in: root) { true } }
        #expect(left(in: root).isEmpty)
    }

    /* A sheet copies what it is given while HushOS is locked. Fails if that counts as handed over, or stays once the sheet was ended. */
    @Test func whatASheetIsStillCopyingIsItsOwn() throws {
        let sheet = ShareWaiting.sheet(in: root)
        try Data("words".utf8).write(to: sheet.appendingPathComponent("file"))
        #expect(ShareWaiting.count(of: alice, in: root) == 0)
        ShareWaiting.sweep(in: root)
        #expect(left(in: sheet) == ["file", "owner"])
        // Looked at behind the phone's own lock, hours later. Fails if a sheet nobody can be asked about loses its files.
        let owner = sheet.appendingPathComponent("owner")
        try FileManager.default.setAttributes([.posixPermissions: 0o000], ofItemAtPath: owner.path)
        ShareWaiting.sweep(in: root, now: Date(timeIntervalSinceNow: 4000))
        #expect(left(in: sheet) == ["file", "owner"])
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: owner.path)
        // Saved: what waits is the same file, and only the sheet's name for it goes.
        let file = sheet.appendingPathComponent("file"), made = try FileManager.default.attributesOfItem(atPath: file.path)[.systemFileNumber] as? Int
        try ShareWaiting.leave([.init(name: "a.pdf", mime: nil, copy: file)], of: alice, in: root) { true }
        #expect(ShareWaiting.count(of: alice, in: root) == 1 && left(in: sheet) == ["owner"])
        let kept = left(in: root).filter { UUID(uuidString: ($0 as NSString).lastPathComponent) != nil && $0.contains("/") }
        #expect(try kept.map { try FileManager.default.attributesOfItem(atPath: root.appendingPathComponent($0).path)[.systemFileNumber] as? Int } == [made])
        ShareWaiting.sweep(in: root) { _ in false }
        #expect(!FileManager.default.fileExists(atPath: sheet.path) && ShareWaiting.count(of: alice, in: root) == 1)
    }

    /* Fails if the sheet leaves some of what it was given and says it failed, or anything for somebody who signed out meanwhile. */
    @Test func allOfItOrNoneOfIt() throws {
        let here = try shared("a.pdf"), gone = ShareWaiting.File(name: "b.pdf", mime: nil, copy: staging.appendingPathComponent("gone"))
        #expect(throws: CocoaError.self) { try ShareWaiting.leave([here, gone], of: alice, in: root) { true } }
        // Signed out before it was put together, before it was handed over, and right after.
        for stood in 0 ..< 3 {
            var asked = 0
            let error = #expect(throws: CocoaError.self) { try ShareWaiting.leave([here], of: alice, in: root) { asked += 1; return asked <= stood } }
            #expect(error?.code == .userCancelled)
        }
        #expect(left(in: root).isEmpty)
        #expect(left(in: staging).count == 1, "the sheet's own copy, to try again")
    }

    /*
     * A sheet ended half way, and a note that is none. Fails if half of what was shared comes in as all of it, if it lies there
     * readable for good, or if a file that can't be told what it is goes without a word.
     */
    @Test func whatNoSheetFinishedNeverComesIn() async throws {
        let half = root.appendingPathComponent("filling-1", isDirectory: true), damaged = root.appendingPathComponent("damaged", isDirectory: true)
        for folder in [half, damaged] {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            try Data("words".utf8).write(to: folder.appendingPathComponent("file"))
        }
        try Data("{".utf8).write(to: damaged.appendingPathComponent("note.json"))
        #expect(ShareWaiting.count(of: alice, in: root) == nil)
        func take(after: TimeInterval) async -> ShareWaiting.Taken {
            await ShareWaiting.take(for: alice, in: root, temporary: base, now: Date(timeIntervalSinceNow: after)) { _, _ in Issue.record("nobody's file"); return true }
        }
        #expect(await take(after: 0) == .init(lost: 1))
        // What a removal that was cut short leaves: nothing was lost with an empty folder, and it doesn't wait for good.
        let empty = root.appendingPathComponent("empty", isDirectory: true)
        try FileManager.default.createDirectory(at: empty, withIntermediateDirectories: true)
        #expect(ShareWaiting.count(of: alice, in: root) == 0)
        #expect(await take(after: 0) == .init())
        #expect(!FileManager.default.fileExists(atPath: empty.path))
        #expect(FileManager.default.fileExists(atPath: half.path), "its sheet may still be at it")
        // Suspended for hours, its sheet still has it; ended, nobody does.
        ShareHandoff.claim(half, pid: 7)
        ShareWaiting.sweep(in: root, now: Date(timeIntervalSinceNow: 4000)) { $0 == 7 }
        #expect(FileManager.default.fileExists(atPath: half.path), "suspended, not gone")
        ShareWaiting.sweep(in: root) { _ in false }
        #expect(left(in: root).isEmpty)
    }

    /* Fails if the walk at each start gives these files the weaker class the rest of the group has. */
    @Test func aStartLeavesTheirProtectionAlone() throws {
        try leave(["a.pdf"], of: alice)
        var reclassed: [String] = []
        Unbacked.protectAll(root) { reclassed.append($0.lastPathComponent) }
        #expect(reclassed == [ShareWaiting.folderName])
        // Nor a sheet's own copies, once the lock was turned on over it. Fails if a start makes them readable behind the phone's lock.
        let sheets = base.appendingPathComponent("share-staging", isDirectory: true)
        for name in ["one", "two"] {
            try FileManager.default.createDirectory(at: sheets.appendingPathComponent(name), withIntermediateDirectories: true)
            try Data("x".utf8).write(to: sheets.appendingPathComponent(name + "/a.pdf"))
        }
        ShareWaiting.shut(sheets.appendingPathComponent("one"))
        var seen: [String] = []
        Unbacked.protectAll(sheets) { seen.append($0.lastPathComponent) }
        #expect(seen == ["share-staging", "two", "a.pdf"])
        #expect(Unbacked.names.contains(ShareWaiting.folderName))
    }
}
