import Foundation
@testable import HushOSKit
import Testing

/*
 * HushOS deleted and installed again starts signed out, and nothing else ever does (`NewInstallation`). The group's folder is a
 * real one on the disk, and the store, the lock, the wipe and the sign-in are the app's; the keychain is this one, which can
 * be locked or keep what it is told to delete.
 */
@MainActor struct NewInstallationTests {
    private final class Keychain: @unchecked Sendable {
        private let lock = NSLock()
        private var items: (session: SharedKeychain.Session?, keys: Bool)
        private var asked = 0
        private var locked = false
        private var refusing = false
        init(session: SharedKeychain.Session? = NewInstallationTests.deleted, keys: Bool = true) { items = (session, keys) }

        /* Before the first unlock nothing can be read. */
        var isLocked: Bool { get { lock.withLock { locked } } set { lock.withLock { locked = newValue } } }
        /* It deletes nothing. */
        var refuses: Bool { get { lock.withLock { refusing } } set { lock.withLock { refusing = newValue } } }
        var session: SharedKeychain.Session? { lock.withLock { items.session } }
        var isEmpty: Bool { lock.withLock { items.session == nil && !items.keys } }
        var deletions: Int { lock.withLock { asked } }
        func store(_ session: SharedKeychain.Session) { lock.withLock { items = (session, true) } }
        func look() -> SharedKeychain.Lookup<SharedKeychain.Session> { lock.withLock { locked ? .failed : .read(items.session) } }
        func left() -> SharedKeychain.Lookup<OwedWipe> { lock.withLock { locked ? .failed : .read(NewInstallation.owed(session: items.session, keys: items.keys)) } }
        func delete() -> Bool {
            lock.withLock {
                asked += 1
                if !refusing { items = (nil, false) }
                return !refusing
            }
        }
    }

    nonisolated static let user = "0b7f1c2e-3d4a-4b5c-8d6e-7f8091a2b3c4"
    nonisolated static let deleted = SharedKeychain.Session(origin: "https://hush.example", token: "deleted", userId: user)
    /* The same person, signed in since. */
    nonisolated static let since = SharedKeychain.Session(origin: "https://hush.example", token: "since", userId: user)

    /* A group folder as iOS makes it, with `extra` in it: a path that ends in a slash is a folder. */
    private func group(_ extra: String...) throws -> URL {
        let group = FileManager.default.temporaryDirectory.appendingPathComponent("group-" + UUID().uuidString, isDirectory: true)
        for path in [".com.apple.mobile_container_manager.metadata.plist", "Library/Caches/", "Library/Preferences/", "File Provider Storage/"] + extra { try put(path, in: group) }
        return group
    }

    private func put(_ path: String, in group: URL) throws {
        let url = group.appendingPathComponent(path)
        let folder = path.hasSuffix("/")
        try FileManager.default.createDirectory(at: folder ? url : url.deletingLastPathComponent(), withIntermediateDirectories: true)
        if !folder { try Data("x".utf8).write(to: url) }
    }

    /* `forgets`: what the store lets go of beside its files (the notices' registration, the contacts' names). */
    private func store(_ group: URL, forgets: @escaping @Sendable () -> Void = {}) -> AccountStore {
        AccountStore(root: group, temporary: group.appendingPathComponent("local/tmp"), forgetStores: forgets)
    }

    private func locked<T: Sendable>(_ group: URL, _ body: @MainActor () async throws -> T) async rethrows -> T {
        try await SessionLock.$file.withValue(group.appendingPathComponent("local/session.lock").path) {
            try await SessionLock.$ask.withValue({ $0.grant() }) {
                try await SessionVerdicts.$home.withValue(group.appendingPathComponent("local/sessions")) { try await body() }
            }
        }
    }

    /* The first things a process does, in their order; `stopped` by the system before the wipe. Whose account it may open then. */
    @discardableResult
    private func start(_ store: AccountStore, _ keychain: Keychain, patience: Duration = .seconds(60), stopped: Bool = false) async -> SharedKeychain.Session? {
        NewInstallation.note(in: store.root)
        // `Unbacked.apply`: made at every start, whatever was found.
        try? FileManager.default.createDirectory(at: store.root.appendingPathComponent("local"), withIntermediateDirectories: true)
        return await locked(store.root) {
            if await NewInstallation.settle(store, patience: patience, left: keychain.left), !stopped, let owed = store.owed() {
                _ = await AccountWipe.run(owed, store: store, stored: keychain.look, patience: patience, locations: { $0() }) { AccountWipe.clear(store, keys: keychain.delete) }
            }
            return keychain.session.flatMap { SharedKeychain.inUse($0, store: store) }
        }
    }

    private func signIn(_ store: AccountStore, _ keychain: Keychain) async throws {
        try await locked(store.root) { try await Self.land(store, keychain) }
    }

    private nonisolated static func land(_ store: AccountStore, _ keychain: Keychain) async throws {
        try await Auth.land(AccountOwner(since), in: store, by: .person, deleteAccount: keychain.delete) { keychain.store(since) }
    }

    /* What 1.16.0 and the versions before it leave, each alone, and what nobody knows. Fails if an update signs anybody out. */
    @Test(arguments: [
        "local/account-owner", "local/session.lock", "local/mirror.sqlite", "local/", "state/last-email.json", "state/", "transfers/records.json", "transfers/",
        "offline/", "kept/", "share-staging/", "account-owner", "mirror.sqlite", "files-parents.json", "Library/Preferences/group.com.hushos.app.plist",
        "Library/Caches/com.apple.nsurlsessiond/", "Library/Application Support/", "File Provider Storage/A file.txt", "Documents/", "something",
    ])
    func whatAnEarlierVersionLeftKeepsThePersonSignedIn(left: String) async throws {
        let group = try group(left)
        defer { try? FileManager.default.removeItem(at: group) }
        // As every version since 0.9.0 leaves it, but for the case of an owner nobody can read.
        if left == "local/account-owner" { try JSONEncoder().encode(AccountOwner(Self.deleted)).write(to: group.appendingPathComponent(left)) }
        let keychain = Keychain()
        #expect(await start(store(group), keychain) == Self.deleted)
        #expect(!keychain.isEmpty)
        #expect(keychain.deletions == 0)
    }

    /* Fails if a folder that can't be looked into counts as an empty one. */
    @Test(arguments: ["", "Library", "Library/Preferences", "File Provider Storage"])
    func aFolderThatCannotBeListedKeepsThePersonSignedIn(folder: String) async throws {
        let group = try group()
        let closed = folder.isEmpty ? group : group.appendingPathComponent(folder)
        try FileManager.default.setAttributes([.posixPermissions: 0o300], ofItemAtPath: closed.path)
        defer {
            try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: closed.path)
            try? FileManager.default.removeItem(at: group)
        }
        let keychain = Keychain()
        #expect(await start(store(group), keychain) == Self.deleted)
        #expect(keychain.deletions == 0)
    }

    /* The word can't be written: a doubt like the others. Fails if anything is deleted without it. */
    @Test func aFolderThatTakesNoWordKeepsThePersonSignedIn() async throws {
        let group = try group()
        defer {
            try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: group.path)
            try? FileManager.default.removeItem(at: group)
        }
        try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: group.path)
        let keychain = Keychain()
        #expect(await start(store(group), keychain) == Self.deleted)
        #expect(keychain.deletions == 0)
    }

    /* Fails if the session, or keys without one, are left to the new installation, or if a sign-in is taken for the deleted one's. */
    @Test func aNewInstallationStartsSignedOut() async throws {
        for keychain in [Keychain(), Keychain(keys: false), Keychain(session: nil)] {
            let group = try group()
            defer { try? FileManager.default.removeItem(at: group) }
            let store = store(group)
            #expect(await start(store, keychain) == nil)
            #expect(keychain.isEmpty)
            #expect(store.owed() == nil)
            try await signIn(store, keychain)
            #expect(await start(store, keychain) == Self.since)
        }
    }

    /* Stopped by the system once the word was written, or once the wipe was written down. Fails if the next start goes on with the account. */
    @Test func aStartCutShortLeavesTheNextOneItsAnswer() async throws {
        let first = try group(), second = try group()
        defer { for group in [first, second] { try? FileManager.default.removeItem(at: group) } }
        let keychain = Keychain()
        NewInstallation.note(in: first)
        #expect(await start(store(first), keychain) == nil)
        #expect(keychain.isEmpty)

        let other = Keychain()
        #expect(await start(store(second), other, stopped: true) == nil)
        #expect(!other.isEmpty)
        #expect(await start(store(second), other) == nil)
        #expect(other.isEmpty)
    }

    /* The keychain keeps everything. Fails if the account opens, at this start or at a later one, or if the next one doesn't try again. */
    @Test func afterARefusedDeletionNobodysAccountOpens() async throws {
        let group = try group()
        defer { try? FileManager.default.removeItem(at: group) }
        let store = store(group), keychain = Keychain()
        keychain.refuses = true
        #expect(await start(store, keychain) == nil)
        #expect(await start(store, keychain) == nil)
        #expect(keychain.session == Self.deleted)
        keychain.refuses = false
        #expect(await start(store, keychain) == nil)
        #expect(keychain.isEmpty)
        #expect(store.owed() == nil)
    }

    /* Locked at the first start, which makes its folders all the same. Fails if the account opens once it is unlocked, or stays. */
    @Test func aKeychainLockedAtTheFirstStartIsAskedAgain() async throws {
        let group = try group()
        defer { try? FileManager.default.removeItem(at: group) }
        let store = store(group), keychain = Keychain()
        keychain.isLocked = true
        #expect(await start(store, keychain) == nil)
        #expect(keychain.deletions == 0)
        try put("local/mirror.sqlite", in: group)
        keychain.isLocked = false
        // Unlocked while that process still runs, before anything asked again.
        #expect(await locked(group) { SharedKeychain.inUse(Self.deleted, store: store) } == nil)
        #expect(await locked(group) { await SessionLaunch.claim(Self.deleted, stored: { keychain.session }, store: store, patience: .seconds(60)) } == .refused)
        #expect(await start(store, keychain) == nil)
        #expect(keychain.isEmpty)
    }

    /* The same, and the person signs in before it was asked again. Fails if their session is taken for the deleted one's. */
    @Test func aSignInSinceIsNeverCleared() async throws {
        let group = try group()
        defer { try? FileManager.default.removeItem(at: group) }
        let store = store(group), keychain = Keychain()
        keychain.isLocked = true
        await start(store, keychain)
        keychain.isLocked = false
        try await signIn(store, keychain)
        #expect(!FileManager.default.fileExists(atPath: group.appendingPathComponent(NewInstallation.word).path))
        #expect(await start(store, keychain) == Self.since)
        // Written late by a process that had looked before the sign-in.
        try put(NewInstallation.word, in: group)
        #expect(await start(store, keychain) == Self.since)
        #expect(keychain.session == Self.since)
    }

    /* A sign-in lands while a start waits to try a refused deletion again. Fails if the start's look came before, and it deletes the new session. */
    @Test func aSignInDuringARetryIsNeverCleared() async throws {
        let group = try group()
        defer { try? FileManager.default.removeItem(at: group) }
        let store = store(group), keychain = Keychain()
        keychain.refuses = true
        await start(store, keychain)
        keychain.refuses = false
        let owed = try #require(store.owed())
        let (tried, waits) = AsyncStream.makeStream(of: Void.self)
        try await locked(group) {
            let gone = await SessionLock.hold(patience: .seconds(60)) { _ in
                let retry = Task { @MainActor in
                    await SessionLock.$tried.withValue({ waits.yield() }) {
                        await AccountWipe.run(owed, store: store, stored: keychain.look, patience: .seconds(60), locations: { $0() }) { AccountWipe.clear(store, keys: keychain.delete) }
                    }
                }
                for await _ in tried { break }
                // `Auth.land`'s step, by the process that has the lock.
                _ = keychain.delete()
                _ = try? store.claim(AccountOwner(Self.since))
                keychain.store(Self.since)
                return retry
            }
            #expect(await gone?.value == .replaced)
        }
        #expect(keychain.session == Self.since)
        #expect(await start(store, keychain) == Self.since)
    }

    /* Stopped after the session and the keys went. Fails if the rest of the wipe (the notices' registration, the contacts' names) isn't gone through again. */
    @Test func theRestGoesThoughTheKeysAreGone() async throws {
        let group = try group()
        defer { try? FileManager.default.removeItem(at: group) }
        let forgotten = AccountWipeTests.Flag()
        let store = store(group) { forgotten.raise() }
        let keychain = Keychain()
        #expect(await start(store, keychain, stopped: true) == nil)
        _ = keychain.delete()
        #expect(!forgotten.isSet)
        #expect(await start(store, keychain) == nil)
        #expect(forgotten.isSet)
        #expect(store.owed() == nil)
    }

    /* The wipe can't be written down. Fails if anything is deleted without that, or if the account opens. */
    @Test func nothingIsDeletedBeforeItIsWrittenDown() async throws {
        let group = try group()
        defer { try? FileManager.default.removeItem(at: group) }
        let store = store(group), keychain = Keychain()
        // In the way of the file.
        try put("local/wipe-owed.json/x", in: group)
        try put(NewInstallation.word, in: group)
        #expect(await start(store, keychain) == nil)
        #expect(keychain.deletions == 0)
        try FileManager.default.removeItem(at: group.appendingPathComponent("local/wipe-owed.json"))
        #expect(await start(store, keychain) == nil)
        #expect(keychain.isEmpty)
    }

    /* The word stays out of backups, and says nothing of whose account it was. */
    @Test func theWordStaysOutOfBackups() throws {
        let group = try group()
        defer { try? FileManager.default.removeItem(at: group) }
        NewInstallation.note(in: group)
        let word = group.appendingPathComponent(NewInstallation.word)
        #expect(try word.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup == true)
        #expect(try Data(contentsOf: word).isEmpty)
    }
}
