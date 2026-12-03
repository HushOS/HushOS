#if os(macOS)
import Foundation
import Testing
@testable import HushOSKit

/* The kit's temporary folder on a Mac, which a sign-out empties: never one it could be led out of. */
@Suite struct MacFolderTests {
    private func place() throws -> URL {
        let url = AppGroup.temporary.appendingPathComponent("folder-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }

    @Test func onlyAFolderOfItsOwnIsTaken() throws {
        let place = try place()
        defer { try? FileManager.default.removeItem(at: place) }
        let own = place.appendingPathComponent("own", isDirectory: true)
        #expect(AppGroup.owned(own) == own)
        // Found again, with what is in it.
        try Data("kept".utf8).write(to: own.appendingPathComponent("file"))
        #expect(AppGroup.owned(own) == own)
        #expect(FileManager.default.fileExists(atPath: own.appendingPathComponent("file").path))

        // A link in its place leads to someone else's files; a file holds nothing; one others may write in isn't its own.
        let link = place.appendingPathComponent("link")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: own)
        #expect(AppGroup.owned(link) == nil)
        let file = place.appendingPathComponent("plain")
        try Data().write(to: file)
        #expect(AppGroup.owned(file) == nil)
        try FileManager.default.setAttributes([.posixPermissions: 0o777], ofItemAtPath: own.path)
        #expect(AppGroup.owned(own) == nil)
    }

    /* Fails if the app takes up another folder when it can't have its own: no later launch, nor a sign-out, would look there. */
    @Test func anAppThatCantHaveItsFolderKeepsNothing() throws {
        let place = try place()
        defer { try? FileManager.default.removeItem(at: place) }
        let kept = AppGroup.kept("com.hushos.mac", in: place)
        #expect(kept == AppGroup.kept("com.hushos.mac", in: place))
        try Data("copy".utf8).write(to: kept.appendingPathComponent("copy"))

        let elsewhere = place.appendingPathComponent("elsewhere", isDirectory: true)
        try FileManager.default.moveItem(at: kept, to: elsewhere)
        try FileManager.default.createSymbolicLink(at: kept, withDestinationURL: elsewhere)
        let refused = AppGroup.kept("com.hushos.mac", in: place)
        #expect(throws: (any Error).self) { try FileManager.default.createDirectory(at: refused, withIntermediateDirectories: true) }
        #expect(throws: (any Error).self) { try Data("copy".utf8).write(to: refused.appendingPathComponent("second")) }
        #expect(try FileManager.default.contentsOfDirectory(atPath: elsewhere.path) == ["copy"])
    }

    /*
     * A file Finder was fetching when the extension ended: decrypted, and in no folder of the app's own. Fails if a sign-out
     * leaves it, which nothing would then look for again.
     */
    @Test func aDownloadFinderLeftHalfDoneGoesWithTheAccount() throws {
        let root = try place(), temporary = try place()
        defer { for url in [root, temporary] { try? FileManager.default.removeItem(at: url) } }
        let version = root.appendingPathComponent("\(Unbacked.finderDownloads)/node/version", isDirectory: true)
        try FileManager.default.createDirectory(at: version, withIntermediateDirectories: true)
        try Data("plaintext".utf8).write(to: version.appendingPathComponent("content.part"))
        // The folder the extension writes in is that one, in the folder it shares with the app.
        #expect(Unbacked.downloads == Unbacked.group.appendingPathComponent(Unbacked.finderDownloads, isDirectory: true))
        AccountStore(root: root, temporary: temporary).wipe()
        #expect(!FileManager.default.fileExists(atPath: root.appendingPathComponent(Unbacked.finderDownloads).path))
    }

    @Test func aProcessThatIsntTheAppHasAFolderNobodyElseUses() throws {
        let shared = FileManager.default.temporaryDirectory.standardizedFileURL
        #expect(AppGroup.temporary.standardizedFileURL != shared)
        #expect(AppGroup.temporary.deletingLastPathComponent().standardizedFileURL == shared)
        #expect(AppGroup.temporary.lastPathComponent != AppGroup.builtIn)
        let mode = try #require(FileManager.default.attributesOfItem(atPath: AppGroup.temporary.path)[.posixPermissions] as? Int)
        #expect(mode == 0o700)
        // The app's folder, its lists and its defaults aren't this process's to open.
        #expect(AppGroup.container == nil)
    }
}
#endif
