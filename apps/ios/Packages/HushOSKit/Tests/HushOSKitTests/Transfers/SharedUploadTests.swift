import Foundation
import Testing
@testable import HushOSKit

/*
 * An upload into somebody else's shared folder, sent by the app itself: its file may be the only copy of a photo or a scan, and
 * has to be there after any stop, until it is uploaded, given up or signed out from.
 */
struct SharedUploadTests {
    private let files = FileManager.default
    private let anna = AccountOwner(userId: "anna", origin: "https://hushos.test"), ben = AccountOwner(userId: "ben", origin: "https://hushos.test")
    private let base = FileManager.default.temporaryDirectory.appendingPathComponent("shared-\(UUID().uuidString)", isDirectory: true)
    private var group: URL { base.appendingPathComponent("group", isDirectory: true) }
    private var root: URL { group.appendingPathComponent("transfers", isDirectory: true) }
    private var temporary: URL { base.appendingPathComponent("tmp", isDirectory: true) }

    /* A picked file as the picker leaves it: in a folder of its own among the temporary ones. */
    private func picked(_ words: String) throws -> URL {
        let folder = temporary.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try files.createDirectory(at: folder, withIntermediateDirectories: true)
        let file = folder.appendingPathComponent("Scan.pdf")
        try Data(words.utf8).write(to: file)
        return file
    }

    private func note(_ owner: AccountOwner, live: Bool = false, at: Date = Date()) -> SharedUpload {
        let halves = PhotoHalf.both()
        return SharedUpload(owner: owner, folderId: "f", workspaceId: "w", file: .init(name: "Scan.pdf", mime: "application/pdf", replaced: .init(id: "old", versionId: "v1"), half: live ? halves.picture : nil),
                            video: live ? .init(name: "Scan.mov", mime: "video/quicktime", replaced: nil, half: halves.video) : nil, videoLeft: false, addedAt: at)
    }

    @Test func theFileOutlastsAStopAndEverySweepOfAStart() throws {
        let now = Date(), first = note(anna, at: now.addingTimeInterval(-60)), second = note(anna, at: now)
        _ = second.keep(try picked("later"), video: nil, in: root)
        _ = first.keep(try picked("the only copy"), video: nil, in: root)

        TemporaryCopies.sweep(in: temporary, launched: true)
        // Days later: the update took its time.
        ShareHandoff.sweepOrphans(keeping: [], now: now.addingTimeInterval(3 * 86400), in: root, running: { _ in false })

        let kept = SharedUpload.kept(of: anna, in: root)
        #expect(kept.map(\.note) == [first, second], "an upload into somebody's folder was forgotten, or its order")
        #expect(try kept.map { try String(contentsOf: try #require($0.file), encoding: .utf8) } == ["the only copy", "later"])
    }

    @Test func nobodyElseGetsItAndASignOutTakesIt() throws {
        let moved = note(anna).keep(try picked("Anna's"), video: nil, in: root)
        AccountStore(root: group, temporary: temporary).wipe()
        #expect(!files.fileExists(atPath: moved.file.path), "a sign-out left the file on the phone")

        let left = note(anna).keep(try picked("Anna's"), video: nil, in: root)
        #expect(SharedUpload.kept(of: ben, in: root).isEmpty)
        #expect(!files.fileExists(atPath: left.file.path), "another account's file stayed")
    }

    /* A Live Photo stopped once its picture was there: sent again whole, the picture would be in the folder twice. */
    @Test func onlyWhatIsNotThereYetComesBack() throws {
        let moved = note(anna, live: true).keep(try picked("picture"), video: try picked("video"), in: root)
        let video = try #require(moved.video)
        #expect(SharedUpload.kept(of: anna, in: root).map { [$0.file, $0.video].compactMap { $0?.lastPathComponent } } == [["content", "video"]])
        SharedUpload.drop(moved.file)
        let left = try #require(SharedUpload.kept(of: anna, in: root).first)
        #expect(left.file == nil && left.video?.lastPathComponent == video.lastPathComponent)
        SharedUpload.drop(video)
        #expect(try files.contentsOfDirectory(atPath: root.path).isEmpty, "the note of an upload that is there stayed, with its name")
    }

    /* Stopped while the server was asked to put it there: it may be there, and Retry would make it two without a word. */
    @Test func aStopBeforeTheServersAnswerLeavesItOpen() throws {
        let file = note(anna).keep(try picked("scan"), video: nil, in: root).file
        #expect(!SharedUpload.isUnsure(file))
        SharedUpload.asking(file)
        #expect(SharedUpload.isUnsure(try #require(SharedUpload.kept(of: anna, in: root).first?.file)))
        SharedUpload.answered(file)
        #expect(!SharedUpload.isUnsure(file), "an upload the server refused was said to be there, maybe")
    }
}
