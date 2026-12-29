import Foundation
import Testing
@testable import HushOSKit

/*
 * One account's data must never show to the next account on this phone: decrypted kept
 * files, files opened or fetched, the queue's copies, the parents index, and the stores
 * behind them. The same six cases as Android's AccountStoreTest.
 */
extension OfflineStore {
@Suite final class AccountStoreTests {
    let root: URL
    let temporary: URL
    let counter = Counter()
    let store: AccountStore

    final class Counter: @unchecked Sendable {
        private let lock = NSLock()
        private var value = 0
        func increment() { lock.lock(); value += 1; lock.unlock() }
        func reset() { lock.lock(); value = 0; lock.unlock() }
        var count: Int { lock.lock(); defer { lock.unlock() }; return value }
    }

    init() {
        let base = FileManager.default.temporaryDirectory.appendingPathComponent("account-store-" + UUID().uuidString, isDirectory: true)
        root = base.appendingPathComponent("group", isDirectory: true)
        temporary = base.appendingPathComponent("tmp", isDirectory: true)
        let counter = counter
        store = AccountStore(root: root, temporary: temporary) { counter.increment() }
    }

    deinit { try? FileManager.default.removeItem(at: root.deletingLastPathComponent()) }

    /* What account A leaves on the phone after keeping, opening, uploading and sharing. */
    var alicesFiles: [URL] {
        [
            root.appendingPathComponent("offline/node-a/version-1/Tax return.pdf"),
            root.appendingPathComponent("transfers/job-1/content"),
            root.appendingPathComponent("share-staging/sheet-1/Scan.pdf"),
            root.appendingPathComponent("share-waiting/sheet-1/Scan.pdf"),
            root.appendingPathComponent("state/offline-entries.json"),
            root.appendingPathComponent("local/files-parents.json"),
            // The rollback marks, sealed, and the plaintext ones an earlier version kept across sign-outs.
            root.appendingPathComponent("local/marks/dm3BIs9g8rvG3OeM5lsOQA.json"),
            // An editor's draft, sealed.
            root.appendingPathComponent("local/drafts/AoryqQ4hNnH9KklxFbvPsw.json"),
            root.appendingPathComponent("local/drafts/PsJk2dQm3nR5tV7xZ9bDfA/AoryqQ4hNnH9KklxFbvPsw.picture"),
            // A photo sealed for backup and not sent yet.
            root.appendingPathComponent("local/photos-out/upload-1/part-1"),
            root.appendingPathComponent(DiskJournal.path),
            root.appendingPathComponent(DiskRefusals.path),
            root.appendingPathComponent(PreviewsAtSave.path + "/mark"),
            // Finder's downloads that were cut off, the drive's and a family's.
            root.appendingPathComponent("downloads/node-a/version-1/content.part"),
            root.appendingPathComponent("family-downloads/opened/family/workspace-a/node-a/version-1/content.part"),
            // A family's join check, named by account and family.
            root.appendingPathComponent("local/groups/alice_family.holds"),
            root.appendingPathComponent("local/settings-marks.json"),
            root.appendingPathComponent("local/sessions/0a1b2c.good"),
            root.appendingPathComponent("local/identity-marks.json.lock"),
            temporary.appendingPathComponent("opened/node-a/version-1/Tax return.pdf"),
            temporary.appendingPathComponent("links/node-d/version-3/Shared.pdf"),
            temporary.appendingPathComponent("kit-1/hushos-recovery-kit.txt"),
            temporary.appendingPathComponent("save-2/Holiday.jpg"),
        ]
    }

    /* Alice's files, written after her sign-in; only what happens afterwards is counted. */
    func leaveAlicesData() throws {
        for file in alicesFiles {
            try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            try Data("decrypted".utf8).write(to: file)
        }
        counter.reset()
    }

    func exists(_ url: URL) -> Bool { FileManager.default.fileExists(atPath: url.path) }

    let alice = AccountOwner(userId: "alice", origin: "https://hushos.com")
    let bob = AccountOwner(userId: "bob", origin: "https://hushos.com")

    @Test func anotherAccountSigningInRemovesTheFirstAccountsData() throws {
        try store.claim(alice)
        try leaveAlicesData()
        #expect(try store.claim(bob))
        for file in alicesFiles { #expect(!exists(file), "\(file.lastPathComponent) survived another account's sign-in") }
        #expect(counter.count == 1)
        #expect(store.owner() == bob)
    }

    @Test func theSameAccountSigningInAgainKeepsWhatItKept() throws {
        // Its session ended (a password changed elsewhere) and it signs back in: kept files stay.
        try store.claim(alice)
        try leaveAlicesData()
        #expect(try !store.claim(AccountOwner(userId: "ALICE", origin: "https://HushOS.com/")))
        for file in alicesFiles { #expect(exists(file), "\(file.lastPathComponent) was lost on the same account's sign-in") }
        #expect(counter.count == 0)
    }

    @Test func dataNobodyIsRecordedAsOwningIsRemovedBeforeASignIn() throws {
        // Kept before the owner was recorded (an older version signed out without wiping).
        try leaveAlicesData()
        try store.claim(bob)
        for file in alicesFiles { #expect(!exists(file), "\(file.lastPathComponent) of an unknown account survived") }
    }

    @Test func signingOutRemovesEverythingAndTheOwner() throws {
        try store.claim(alice)
        try leaveAlicesData()
        store.wipe()
        for file in alicesFiles { #expect(!exists(file), "\(file.lastPathComponent) survived sign-out") }
        #expect(counter.count == 1)
        #expect(store.owner() == nil)
    }

    /*
     * A run reading the account's files ends with its sign-out, what it made no longer counted, and no padding of it is
     * fetched after; an archive still opening is refused. The app's store holds the process's own tools and the app's
     * archives, where every screen's are: with a set of its own, as a test's has, a sign-out would leave them going.
     */
    @Test(.timeLimit(.minutes(5))) func signingOutEndsTheFileToolsAtWork() async throws {
        let tools = store.tools
        let (run, held) = await atWork(store)
        #expect(tools.budget.waiting() == 1000)
        let born = tools.drains.generation
        let opening = ArchiveSessions.$account.withValue(store.archives) { ArchiveSessions.generation }
        store.wipe()
        // Whoever waits on the run is let go at once, its thread still held. Only the test's time limit, a failure, frees it before.
        await withTaskCancellationHandler {
            await #expect(throws: ToolCancelled.self) { try await run.value }
        } onCancel: { held.signal() }
        held.signal()
        #expect(tools.budget.waiting() == 0)
        #expect(tools.drains.generation != born, "padding owed from before the sign-out would still be fetched")

        #expect(ArchiveSessions.$account.withValue(store.archives) { ArchiveSessions.generation } != opening, "an archive opened across the sign-out would stay open")

        let app = AccountStore.shared
        #expect(app.tools.runs === ToolRuns.shared)
        #expect(app.tools.budget === ToolRuns.budget)
        #expect(app.tools.drains === PaddingDrains.shared)
        #expect(app.archives == ArchiveSessions.account)
    }

    /*
     * Another store's sign-out is nothing to this one: its run goes on to its end, what it made stays counted, its padding
     * is still fetched and its archives stay open. Fails if stores share the process's tools or the app's archives, when a
     * sign-out in one suite ended the work of every other beside it.
     */
    @Test(.timeLimit(.minutes(10))) func signingOutOfOneStoreLeavesAnothersFileToolsAtWork() async throws {
        let base = root.deletingLastPathComponent()
        let other = AccountStore(root: base.appendingPathComponent("other", isDirectory: true), temporary: base.appendingPathComponent("other-tmp", isDirectory: true)) {}
        let (run, held) = await atWork(other)
        let drains = other.tools.drains.generation
        let archives = ArchiveSessions.$account.withValue(other.archives) { ArchiveSessions.generation }
        store.wipe()
        held.signal()
        try await run.value
        #expect(other.tools.budget.waiting() == 1000)
        #expect(other.tools.drains.generation == drains)
        #expect(ArchiveSessions.$account.withValue(other.archives) { ArchiveSessions.generation } == archives)
    }

    /* A run of the store's tools, what it made counted, its thread held until `held` is signalled; or one that failed before that. */
    private func atWork(_ store: AccountStore) async -> (run: Task<Void, Error>, held: DispatchSemaphore) {
        let held = DispatchSemaphore(value: 0)
        let (begun, begin) = AsyncStream.makeStream(of: Void.self)
        let tools = store.tools
        let run = Task {
            // A run that fails before its work is held ends the wait too, and its error is the test's.
            defer { begin.finish() }
            // Never the watchdog's to end: a held thread makes no progress, however long a full run keeps this test waiting.
            try await tools.runs.run("Extracting Photos.zip", watchdog: .seconds(3600)) { control in
                _ = try tools.budget.produce(bytes: 1000, control: control)
                begin.finish()
                held.wait()
            }
        }
        for await _ in begun {}
        return (run, held)
    }

    @Test func aRemovedDeviceKeepsNothingOfTheAccountEither() throws {
        try store.claim(alice)
        try leaveAlicesData()
        store.wipeAfterRemoval()
        for file in alicesFiles { #expect(!exists(file), "\(file.lastPathComponent) survived the removal") }
        #expect(counter.count == 1)
        #expect(store.owner() == nil)
    }

    @Test func aSessionFromBeforeTheStoreKeepsItsOwnData() throws {
        // Already signed in when this version first runs: nothing is wiped, and it is recorded.
        try leaveAlicesData()
        try store.adopt(alice)
        for file in alicesFiles { #expect(exists(file)) }
        #expect(store.owner() == alice)
        // Then someone else signs in: Alice's data goes.
        try store.claim(bob)
        for file in alicesFiles { #expect(!exists(file)) }
    }

    @Test func whatIsNotAccountDataInTheGroupStays() throws {
        // The group's own preferences (the server address lives beside them) are not the account's:
        // a wipe that emptied the whole container would take them too.
        let preferences = root.appendingPathComponent("Library/Preferences/\(SharedKeychain.accessGroup).plist")
        try FileManager.default.createDirectory(at: preferences.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("settings".utf8).write(to: preferences)
        try store.claim(alice)
        try store.claim(bob)
        #expect(exists(preferences))
    }

    @Test func theSameUserIdOnAnotherServerIsAnotherAccount() throws {
        // A staging server restored from production's database hands out the same user ids.
        try store.claim(alice)
        try leaveAlicesData()
        #expect(try store.claim(AccountOwner(userId: "alice", origin: "https://staging.hushos.com")))
        for file in alicesFiles { #expect(!exists(file), "\(file.lastPathComponent) survived a sign-in to another server") }
    }

    /* What an older version wrote: the user id alone, without its server. */
    func recordBareUserId(_ userId: String) throws {
        let file = root.appendingPathComponent("local/account-owner")
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data(userId.utf8).write(to: file)
    }

    @Test func anOwnerRecordedWithoutItsServerIsNobodyAtSignIn() throws {
        // Which server the data came from is unknown, so a sign-in cannot claim it as its own.
        try leaveAlicesData()
        try recordBareUserId("alice")
        #expect(store.owner() == nil)
        #expect(try store.claim(alice))
        for file in alicesFiles { #expect(!exists(file)) }
    }

    @Test func aSessionAtLaunchCompletesItsOwnBareRecordButNotAnothers() throws {
        try leaveAlicesData()
        try recordBareUserId("alice")
        try store.adopt(alice)
        for file in alicesFiles { #expect(exists(file), "\(file.lastPathComponent) was lost upgrading its own record") }
        #expect(store.owner() == alice)
        // The record says Alice, the session at launch is Bob's: Alice's data goes.
        try store.adopt(bob)
        for file in alicesFiles { #expect(!exists(file), "\(file.lastPathComponent) survived another account's session at launch") }
        #expect(store.owner() == bob)
    }

    /*
     * Whose data is on the phone can't be read, or a new name can't be written: nobody is let in, whichever way, and nothing goes.
     * Fails if a record that doesn't answer passes for none (the next account would be shown what is here), or for another's.
     */
    @Test(arguments: [0, 0o500]) func aPhoneThatCantSayWhoseItIsLetsNobodyIn(mode: Int) throws {
        try store.claim(alice)
        try leaveAlicesData()
        let folder = root.appendingPathComponent("local"), file = folder.appendingPathComponent("account-owner")
        func set(_ mode: Int) throws { try FileManager.default.setAttributes([.posixPermissions: mode], ofItemAtPath: folder.path) }
        let session = SharedKeychain.Session(origin: "https://hushos.com", token: "t", userId: "alice")
        #expect(SharedKeychain.inUse(session, store: store) == session)
        if mode == 0 {
            try FileManager.default.setAttributes([.posixPermissions: 0], ofItemAtPath: file.path)
            for owner in [alice, bob] {
                #expect(throws: SessionBusy.self) { try store.claim(owner) }
                #expect(throws: SessionBusy.self) { try store.adopt(owner) }
            }
            #expect(SharedKeychain.inUse(session, store: store) == nil)
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
        } else {
            try FileManager.default.removeItem(at: file)
            try set(mode)
            #expect(throws: SessionBusy.self) { try store.adopt(alice) }
            try set(0o700)
        }
        for file in alicesFiles { #expect(exists(file), "\(file.lastPathComponent) went though nobody could say whose it was") }
        try store.adopt(alice)
        #expect(SharedKeychain.inUse(session, store: store) == session)
        for file in alicesFiles { #expect(exists(file)) }
    }

    /*
     * The Mac's start, about a session that is good: what stands in its way and will still stand there at once is refused, and only
     * another session or another word of this one asks to look again. Fails if the start goes round for ever, with nothing on screen.
     */
    @Test @MainActor func aSessionThatCantHaveThePhoneIsRefused() async throws {
        let folder = root.appendingPathComponent("local"), file = folder.appendingPathComponent("account-owner")
        func set(_ mode: Int, _ url: URL) throws { try FileManager.default.setAttributes([.posixPermissions: mode], ofItemAtPath: url.path) }
        func session(_ user: String) -> SharedKeychain.Session { .init(origin: "https://hushos.com", token: user, userId: user) }
        func claim(_ user: String, stored: String? = nil) async -> SessionLaunch.Claim {
            await SessionLock.$file.withValue(root.appendingPathComponent("session.lock").path) {
                await SessionLock.$ask.withValue({ $0.grant() }) { await SessionLaunch.claim(session(user), stored: { session(stored ?? user) }, store: store) }
            }
        }
        try await SessionVerdicts.$home.withValue(root.appendingPathComponent("verdicts", isDirectory: true)) {
            try store.claim(alice)
            try leaveAlicesData()
            try set(0, file)
            for user in ["alice", "bob"] { #expect(await claim(user) == .refused) }
            for file in alicesFiles { #expect(exists(file), "\(file.lastPathComponent)") }
            try set(0o600, file)
            #expect(await claim("alice") == .mine)
            #expect(await claim("alice", stored: "bob") == .changed)
            // One that isn't stored any more takes nothing of the account that is.
            #expect(await claim("bob", stored: "alice") == .changed)
            #expect(store.owner() == alice)
            SessionVerdicts.suspend(session("alice"))
            #expect(await claim("alice") == .changed)
            // Another account's session gets the phone, once what is here has gone.
            #expect(await claim("bob") == .mine)
            #expect(store.owner() == bob)
            for file in alicesFiles { #expect(!exists(file), "\(file.lastPathComponent)") }
        }
    }

    /* A phone nobody has used, whose disk doesn't take the name: what the next account kept would be nobody's. */
    @Test func anAccountWhoseNameCantBeWrittenIsntLetIn() throws {
        let folder = root.appendingPathComponent("local")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        func set(_ mode: Int) throws { try FileManager.default.setAttributes([.posixPermissions: mode], ofItemAtPath: folder.path) }
        try set(0o500)
        #expect(throws: SessionBusy.self) { try store.claim(alice) }
        try set(0o700)
        #expect(try store.claim(alice))
        #expect(exists(folder.appendingPathComponent("account-owner")))
    }

    /* A kept folder and the files it brought, as the store keeps them. */
    func opened(_ id: String, folder: Bool, name: String) -> Opened {
        let node = NodeView(id: id, workspaceId: "w", parentId: "p", kind: folder ? "folder" : "file", keyEpoch: 1, parentKeyEpoch: 1,
                            keyEnvelope: "", metadataVersion: 1, metadataEnvelope: "", currentVersion: nil, trashedAt: nil,
                            changeSeq: 1, createdAt: nil, updatedAt: nil)
        return Opened(node: node, metadata: NodeMetadata(name: name, mime: nil, size: 3, modified: nil, attributes: [:]), nodeKey: nil)
    }

    @Test func keptFoldersAndTheirFilesGoWithTheAccount() throws {
        Offline.forgetAll()
        Offline.rememberFolder(opened("folder-1", folder: true, name: "Lisbon"))
        try Offline.listEarly(opened("inside-1", folder: false, name: "a.jpg"), folder: "folder-1")
        // What sign-out and another account's sign-in run (AccountStore.shared's stores).
        Offline.forgetAll()
        #expect(Offline.keptFolders().isEmpty)
        #expect(Offline.entries().isEmpty)
        #expect(Offline.keptBy("inside-1") == nil)
    }

    @Test func removingAKeptFolderTakesItsFilesButNotOnesKeptOnTheirOwn() throws {
        let phone = try KeptStoreTests.Phone()
        try Offline.$home.withValue(phone.home) {
            let own = try phone.place(), inside = try phone.place(), work = phone.row(try phone.place(), "Work", folder: true)
            for (place, text) in [(own, "own"), (inside, "inside")] { try phone.put(place, text) }
            KeptLists.opened(try phone.key(), userId: phone.userId)
            func at(_ place: KeptPlace) -> Offline.KeptID { Offline.KeptID(id: place.nodeId, workspaceId: place.workspaceId) }
            // Kept on its own first, then its folder is kept: it stays its own.
            #expect(Offline.remember(phone.row(own, "own.pdf")))
            Offline.rememberFolder(work)
            #expect(Offline.remember(phone.row(own, "own.pdf"), folder: work.id) && Offline.remember(phone.row(inside, "b.jpg"), folder: work.id))
            #expect(Offline.keptBy(at(inside))?.name == "Work")
            #expect(Offline.keptBy(at(own)) == nil)
            // A refresh of a file kept with the folder keeps it with the folder.
            #expect(Offline.remember(phone.row(inside, "b.jpg")))
            #expect(Offline.keptBy(at(inside))?.id == work.id)
            Offline.forgetFolder(Offline.KeptID(work, family: nil))
            #expect(!Offline.isFolderKept(Offline.KeptID(work, family: nil)))
            #expect(!Offline.isKept(at(inside)))
            #expect(Offline.isKept(at(own)))
        }
    }
}
}
