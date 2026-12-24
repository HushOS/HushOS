import Foundation
@testable import HushOSKit
import Testing

/*
 * HushOS deleted and installed again starts signed out, and nothing else ever does (`NewInstallation`). The group's folder is a
 * real one on the disk; the keychain is this one, which can refuse.
 */
struct NewInstallationTests {
    private final class Keychain: @unchecked Sendable {
        private let lock = NSLock()
        private var items: NewInstallation.Stored
        private var cleared = 0
        /* Before the first unlock nothing can be read. */
        var isLocked = false
        /* The device's items that won't go. */
        var refuses = false

        init(session: String? = "one", device: String? = "one", identity: String? = "one") { items = .init(session: session, device: device, identity: identity) }

        var now: NewInstallation.Stored { lock.withLock { items } }
        var clears: Int { lock.withLock { cleared } }
        func signIn(_ name: String) { lock.withLock { items = .init(session: name, device: name, identity: name) } }
        func read() -> SharedKeychain.Lookup<NewInstallation.Stored> { isLocked ? .failed : .read(now) }
        func clear() -> Bool {
            lock.withLock {
                cleared += 1
                items = refuses ? .init(session: nil, device: items.device, identity: items.identity) : .init()
                return !refuses
            }
        }
    }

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

    @discardableResult
    private func start(_ group: URL, _ keychain: Keychain, patience: TimeInterval = 2) -> Bool {
        NewInstallation.settle(in: group, patience: patience, stored: keychain.read, clear: keychain.clear)
    }

    /* What 1.16.0 and the versions before it leave, each alone, and what nobody knows. Fails if an update signs anybody out. */
    @Test(arguments: [
        "local/account-owner", "local/session.lock", "local/mirror.sqlite", "local/", "state/last-email.json", "state/", "transfers/records.json", "transfers/",
        "offline/", "kept/", "share-staging/", "account-owner", "mirror.sqlite", "files-parents.json", "Library/Preferences/group.com.hushos.app.plist",
        "Library/Caches/com.apple.nsurlsessiond/", "Library/Application Support/", "File Provider Storage/A file.txt", "Documents/", "something",
    ])
    func whatAnEarlierVersionLeftKeepsThePersonSignedIn(left: String) throws {
        let group = try group(left)
        defer { try? FileManager.default.removeItem(at: group) }
        let keychain = Keychain()
        #expect(!start(group, keychain))
        #expect(keychain.now == .init(session: "one", device: "one", identity: "one"))
        #expect(keychain.clears == 0)
    }

    /* Fails if a folder that can't be looked into counts as an empty one. */
    @Test(arguments: ["", "Library", "Library/Preferences", "File Provider Storage"])
    func aFolderThatCannotBeListedKeepsThePersonSignedIn(folder: String) throws {
        let group = try group()
        let closed = folder.isEmpty ? group : group.appendingPathComponent(folder)
        try FileManager.default.setAttributes([.posixPermissions: 0o300], ofItemAtPath: closed.path)
        defer {
            try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: closed.path)
            try? FileManager.default.removeItem(at: group)
        }
        let keychain = Keychain()
        #expect(!start(group, keychain))
        #expect(keychain.clears == 0)
        #expect(!start(FileManager.default.temporaryDirectory.appendingPathComponent("no-such-" + UUID().uuidString), keychain))
        #expect(keychain.clears == 0)
    }

    /* Fails if any one of the three is left to the new installation. */
    @Test func aNewInstallationStartsSignedOut() throws {
        for keychain in [Keychain(), Keychain(device: nil, identity: nil), Keychain(session: nil, identity: nil), Keychain(session: nil, device: nil)] {
            let group = try group()
            defer { try? FileManager.default.removeItem(at: group) }
            #expect(start(group, keychain))
            #expect(keychain.now.isEmpty)
            // The person signs in, and the next start leaves that alone, though this one made nothing else in the folder.
            keychain.signIn("two")
            try put("local/session.lock", in: group)
            #expect(!start(group, keychain))
            #expect(keychain.now.session == "two")
        }
    }

    /* Stopped by the system once the lock's file was made, with nothing cleared. Fails if that file makes the folder look used. */
    @Test func aStartCutShortLeavesTheNextOneItsAnswer() throws {
        let group = try group(NewInstallation.lockFile)
        defer { try? FileManager.default.removeItem(at: group) }
        let keychain = Keychain()
        #expect(start(group, keychain))
        #expect(keychain.now.isEmpty)
    }

    /* The keychain keeps the device's keys, and the rest of that start makes its folders. Fails if the next one doesn't go on. */
    @Test func whatTheKeychainRefusedGoesAtTheNextStart() throws {
        let group = try group()
        defer { try? FileManager.default.removeItem(at: group) }
        let keychain = Keychain()
        keychain.refuses = true
        #expect(!start(group, keychain))
        #expect(keychain.now.device == "one")
        try put("local/mirror.sqlite", in: group)
        keychain.refuses = false
        #expect(start(group, keychain))
        #expect(keychain.now.isEmpty)
        // Done: nothing is owed any more.
        keychain.signIn("one")
        #expect(!start(group, keychain))
        #expect(keychain.now.session == "one")
    }

    /* The same, but somebody signed in before the next start. Fails if what was owed takes the new session. */
    @Test func aSignInSinceIsNeverCleared() throws {
        let group = try group()
        defer { try? FileManager.default.removeItem(at: group) }
        let keychain = Keychain()
        keychain.refuses = true
        start(group, keychain)
        try put("local/session.lock", in: group)
        keychain.refuses = false
        keychain.signIn("two")
        #expect(!start(group, keychain))
        #expect(keychain.now.session == "two")
        #expect(keychain.clears == 1)
    }

    /* Before the first unlock. Fails if a keychain that doesn't answer is cleared, or taken for one with nothing in it for good. */
    @Test func aLockedKeychainIsAskedAgain() throws {
        let group = try group()
        defer { try? FileManager.default.removeItem(at: group) }
        let keychain = Keychain()
        keychain.isLocked = true
        #expect(!start(group, keychain))
        #expect(keychain.clears == 0)
        keychain.isLocked = false
        #expect(start(group, keychain))
        #expect(keychain.now.isEmpty)
    }

    /* The app and the share sheet begin at once. Fails if one goes on while the other still clears, or takes a session made since. */
    @Test func twoStartsAtOnceClearOnce() async throws {
        let group = try group()
        defer { try? FileManager.default.removeItem(at: group) }
        let keychain = Keychain()
        let cleared = await withTaskGroup(of: Bool.self) { tasks in
            for _ in 0..<2 {
                tasks.addTask {
                    let cleared = NewInstallation.settle(in: group, stored: keychain.read, clear: { usleep(50_000); return keychain.clear() })
                    #expect(keychain.now.isEmpty)
                    return cleared
                }
            }
            return await tasks.reduce(0) { $0 + ($1 ? 1 : 0) }
        }
        #expect(cleared == 1)
        #expect(keychain.clears == 1)
    }
}
