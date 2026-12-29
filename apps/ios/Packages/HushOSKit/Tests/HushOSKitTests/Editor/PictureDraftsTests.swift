import Foundation
import HushOSCore
import Synchronization
import Testing
@testable import HushOSKit

/* A picture's unsaved changes put away for the app lock: they and the picture they are made on, sealed, and nothing else left of them. */
@Suite final class PictureDraftsTests {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("drafts-" + UUID().uuidString, isDirectory: true)
    let key = Data((1...32).map { UInt8($0) })
    let place = DraftPlace(userId: "6b1a3f0e-2c4d-4e5f-8a9b-0c1d2e3f4a5b", workspaceId: "0d4f2a1b-9c8e-4f7a-b6d5-e4c3b2a1f0e9", nodeId: "5f0c1d2e-3a4b-4c5d-9e6f-7a8b9c0d1e2f")
    static let base = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d"
    static let redrawn = "1c2d3e4f-5a6b-4c7d-8e9f-a0b1c2d3e4f5"
    static let now: UInt64 = 1_763_650_440_000
    static let redaction = ImageEditOp.redact(left: 1, top: 2, width: 3, height: 4, colour: 0)
    let work = PictureWork(base: base, source: redrawn, parent: "5f0c1d2e-0000-4c5d-9e6f-7a8b9c0d1e2f", saved: ImageEdit([.rotate(turns: 1)]), changes: ImageEdit([.rotate(turns: 1), redaction], removeDetails: true),
                           known: [base: ImageShown(operations: [redaction], location: true)], photo: "canary.jpg", apart: true)
    /* Two chunks and a bit. */
    let bytes = Data(repeating: 7, count: 11_000_000) + Data("canary".utf8)

    deinit { try? FileManager.default.removeItem(at: folder) }

    func store(now: UInt64 = PictureDraftsTests.now) -> DraftStore { DraftStore(folder: folder, now: { now }) }
    func files() -> [URL] { store().names().map { folder.appendingPathComponent($0) } }
    func found(_ lookup: PictureLookup) -> (PictureWork, Data)? { if case .found(let work, let bytes) = lookup { (work, bytes) } else { nil } }
    func isAbsent(_ lookup: PictureLookup) -> Bool { if case .absent = lookup { true } else { false } }

    @Test func thePictureAndItsChangesComeBackToTheSameAccountAndFileOnly() throws {
        #expect(store().write(work, of: bytes, at: place, key: key))
        for file in files() {
            let kept = try Data(contentsOf: file)
            #expect(kept.range(of: Data("canary".utf8)) == nil && kept.range(of: Data(place.nodeId.utf8)) == nil && !file.path.contains(place.nodeId))
        }
        let (back, picture) = try #require(found(store().picture(at: place, key: key)))
        #expect(picture == bytes && back == work)
        // Nor does the text editor take it for a text's.
        #expect(store().read(at: place, key: key).isAbsent)
        #expect(isAbsent(store().picture(at: DraftPlace(userId: place.userId, workspaceId: place.workspaceId, nodeId: Self.base), key: key)))
        #expect(isAbsent(store().picture(at: place, key: Data(repeating: 9, count: 32))))
        // Saved or given up: nothing of the picture stays, and what the disk keeps isn't called gone.
        let place = try #require(files().first).deletingLastPathComponent().path, at = self.place
        try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: place)
        #expect(!store().removePicture(at: at, key: key))
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: place)
        #expect(store().removePicture(at: at, key: key))
        #expect(files().isEmpty)
    }

    /* Locked again and again over the same picture. Fails if every lock leaves another copy of it. */
    @Test func theLastOneStaysAndOneThatDoesNotOpenGoesWhole() throws {
        store().write(work, of: bytes, at: place, key: key)
        store().write(work, of: Data("smaller".utf8), at: place, key: key)
        #expect(files().count == 2)
        #expect(found(store().picture(at: place, key: key))?.1 == Data("smaller".utf8))
        let object = try #require(files().first { $0.pathExtension == "object" })
        // One that only can't be read now is no verdict on it.
        try FileManager.default.setAttributes([.posixPermissions: 0], ofItemAtPath: object.path)
        if case .unavailable = store().picture(at: place, key: key) {} else { Issue.record("taken for none, or for damaged") }
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: object.path)
        #expect(found(store().picture(at: place, key: key)) != nil)
        var sealed = try Data(contentsOf: object)
        sealed[3] ^= 1
        try sealed.write(to: object)
        #expect(isAbsent(store().picture(at: place, key: key)) && files().isEmpty)
    }

    /* Signed out since the editor opened, too old, or pushed out by fifty newer ones. Fails if the picture stays without its record. */
    @Test func nothingStaysPastAWipeItsAgeOrTheCaps() {
        #expect(!store().write(work, of: Data("a".utf8), at: place, key: key, asked: DraftGeneration(wipe: "another", ends: 0)) && files().isEmpty)
        store().write(work, of: Data("a".utf8), at: place, key: key)
        #expect(isAbsent(store(now: Self.now + draftLimits().maxAgeMs + 1).picture(at: place, key: key)) && files().isEmpty)
        for n in 0...50 {
            let at = DraftPlace(userId: place.userId, workspaceId: place.workspaceId, nodeId: String(format: "5f0c1d2e-3a4b-4c5d-9e6f-%012d", n))
            #expect(store(now: Self.now + UInt64(n)).write(work, of: Data("a".utf8), at: at, key: key))
        }
        #expect(files().filter { $0.pathExtension == "picture" }.count == 50 && files().filter { $0.pathExtension == "object" }.count == 50)
    }

    /*
     * What a save asks about is the same after the lock. Fails if a redaction is no longer asked about, if one is that wasn't (every
     * version this session knows is without a place), or if changes back at what was saved still count as unsaved.
     */
    @Test func aSaveAsksAfterTheLockWhatItAskedBefore() {
        let turned = ImageEdit([.rotate(turns: 1)])
        for place in [true, false] {
            var state = ImageSaveState(apart: false, width: 100, height: 100, hasLocation: place, versionId: "v1")
            state.landed(turned, as: "v2", .version)
            let changes = ImageEdit([.rotate(turns: 1), Self.redaction])
            let kept = state.kept(changes, over: "v2", source: "v1", in: nil, photo: "a.jpg")
            let back = ImageSaveState(kept, width: 100, height: 100, hasLocation: place)
            #expect(back == state && back.changed(changes) && !back.changed(turned))
            #expect(back.plan(changes, shared: true, behind: back.behind(["v2", "v1"], over: "v2")) == .ask(.redaction))
            let bare = ImageEdit([.rotate(turns: 1)], removeDetails: true)
            #expect(back.plan(bare, shared: true, behind: back.behind(["v2", "v1"], over: "v2")) == (place ? .ask(.location) : .version))
        }
    }

    /* Replace and delete saved, and left the original in the history. Fails if the lock closes over that before it was read. */
    @Test func aPurgeThatLeftAVersionIsReadBeforeTheLock() {
        var state = ImageSaveState(apart: false, width: 100, height: 100, hasLocation: false, versionId: "v1")
        let edit = ImageEdit([Self.redaction])
        #expect(state.atLock(ImageEdit()) == .clear && state.atLock(edit) == .keep)
        state.landed(edit, as: "v2", .replaced(.notAll))
        #expect(state.atLock(edit) == .stay)
        state.acknowledged()
        #expect(state.atLock(edit) == .clear)
    }

    /*
     * The person unlocks and gives the changes up while the lock is still writing them. Fails if what is written after that stays, to
     * come back at the next Edit; if a removal the disk refused is taken for done; or if an editor removes a draft it never read.
     */
    @MainActor @Test func changesGivenUpWhileTheyAreWrittenGoToo() async {
        let disk = Mutex(false), refuses = Mutex(true), removals = Mutex(0)
        let remove: @Sendable () async -> Bool = {
            removals.withLock { $0 += 1 }
            guard !refuses.withLock({ $0 }) else { return false }
            disk.withLock { $0 = false }
            return true
        }
        let stranger = KeptPicture()
        #expect(await stranger.drop(remove).value && removals.withLock { $0 } == 0)
        let kept = KeptPicture()
        let writing = kept.keep {
            try? await Task.sleep(for: .milliseconds(100))
            disk.withLock { $0 = true }
            return true
        }
        let dropping = kept.drop(remove)
        #expect(await writing.value)
        #expect(await !dropping.value && disk.withLock { $0 })
        refuses.withLock { $0 = false }
        #expect(await kept.drop(remove).value && !disk.withLock { $0 })
    }

    /*
     * The screens are rebuilt (an unfold) with a picture unsaved, after its family's end was found by another process. Fails if the editor
     * presented again writes it back under a generation of its own, or if it, or one opened again after the lock, stays open.
     */
    @MainActor @Test func aRebuiltEditorKeepsTheGenerationItOpenedUnder() throws {
        let (first, ends) = (KeptPicture(), FamilyEnds())
        func ended(_ picture: KeptPicture) throws -> Bool { ends.ended(place.workspaceId, of: place.userId, since: try #require(picture.ends)) }
        first.opened(store(), ends: ends)
        let read = first.reading(owned: false)
        #expect(store().write(work, of: Data("picture".utf8), at: place, key: key, asked: try #require(read.generation)))
        #expect(store().removeWorkspace(place.workspaceId, userId: place.userId, files: { [] }, key: key))
        ends.post([place.workspaceId], of: place.userId)
        read.opened(store(), ends: ends)
        #expect(try ended(read))
        #expect(!store().write(work, of: Data("picture".utf8), at: place, key: key, asked: try #require(read.generation)) && files().isEmpty)
        let next = KeptPicture()
        next.opened(store(), ends: ends)
        #expect(try !ended(next))
        // One that goes on with an editor the lock closed before the end is no newer than that one.
        next.resumed(KeptEditor(ref: NodeRef(workspaceId: place.workspaceId, nodeId: place.nodeId), image: true, unsaved: true, offered: false, grant: nil, ends: 0))
        #expect(try ended(next))
        #expect(store().write(work, of: Data("picture".utf8), at: place, key: key, asked: try #require(next.generation)))
    }

    /*
     * Changes are discarded, and the picture is opened again while they are still being removed. Fails if the next editor reads them: it
     * would show what was given up, and lose its record a moment later.
     */
    @MainActor @Test func theNextEditorReadsAfterTheLastOnesRemoval() async {
        store().write(work, of: Data("picture".utf8), at: place, key: key)
        let (store, place, key) = (store(), place, key)
        #expect(store.holdsPicture(at: place, key: key))
        KeptPicture(owned: true).drop {
            try? await Task.sleep(for: .milliseconds(200))
            return store.removePicture(at: place, key: key)
        }
        #expect(isAbsent(await DraftLane.read { store.picture(at: place, key: key) }))
        #expect(!store.holdsPicture(at: place, key: key))
    }

    /*
     * Another device put a text in the photo's place, and the phone is offline. Fails if opening the file waits for the new one, also
     * where it may only be viewed since the app locked over the editor; if Edit then opens the text and leaves the changes out of reach;
     * or if a picture given up a moment ago still counts, or one of a file that is only viewed.
     */
    @MainActor @Test func aKeptPictureComesBeforeTheFileInItsPlace() async throws {
        let (store, place, key) = (store(), place, key)
        store.write(work, of: Data("picture".utf8), at: place, key: key)
        let look: @Sendable () async -> Bool = { store.holdsPicture(at: place, key: key) }
        let file = NodeRef(workspaceId: place.workspaceId, nodeId: place.nodeId)
        func atOnce(edits: Bool = true, _ waiting: KeptEditor? = nil) async -> Bool { await KeptFirst.opensAtOnce(file, editTools: edits, waiting: waiting, look: look) }
        func editor(_ ref: NodeRef, image: Bool = true, unsaved: Bool = true) -> KeptEditor { KeptEditor(ref: ref, image: image, unsaved: unsaved, offered: false, grant: nil, ends: 0) }
        #expect(await atOnce())
        #expect(await atOnce(edits: false, editor(file)))
        #expect(await !atOnce(edits: false))
        #expect(await !atOnce(edits: false, editor(NodeRef(workspaceId: place.workspaceId, nodeId: place.workspaceId))))
        #expect(await !atOnce(edits: false, editor(file, image: false)))
        #expect(KeptFirst.opensImage(text: true, kept: await look()) == true)
        #expect(KeptFirst.opensImage(text: true, kept: nil) == nil && KeptFirst.opensImage(text: false, kept: nil) == true)
        KeptPicture(owned: true).drop {
            try? await Task.sleep(for: .milliseconds(200))
            return store.removePicture(at: place, key: key)
        }
        #expect(await !atOnce())
        #expect(KeptFirst.opensImage(text: true, kept: await look()) == false)
    }

    @MainActor @Test func undoGoesBackToWhatWasSaved() {
        let marking = ImageMarking(width: 100, height: 100, kept: work)
        #expect(marking.edit == work.changes)
        _ = marking.undo()
        #expect(marking.list.operations == work.saved.operations && !marking.list.canUndo)
    }
}
