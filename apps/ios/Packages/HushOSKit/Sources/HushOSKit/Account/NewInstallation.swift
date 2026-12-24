import CryptoKit
import Foundation

/*
 * HushOS deleted from an iPhone and installed again starts signed out. iOS deletes the group's folder with the app and leaves
 * the keychain, so the new installation found the session and the keys of the one that was deleted.
 *
 * New is only: a session or a device's key in the keychain, and a group folder that could be listed and holds nothing but what
 * iOS puts there itself. Every doubt keeps the person signed in, an update above all: every version that could sign in left
 * its own files in that folder, and a name nobody knows counts as one of them.
 *
 * Asked first of all in the app, the Files extension and the share sheet: `Unbacked` makes its folders as soon as it is asked
 * anything, and the folder says nothing after that. The lock and what is still to clear are files of ours as well, beside
 * `local`: their names say nothing about how old the installation is, so a start cut short leaves the next one its answer.
 */
public enum NewInstallation {
    static let lockFile = "new-installation.lock"
    /* What a start began to clear (`Stored`): the next one goes on with it, whatever has come into the folder since. */
    static let owedFile = "new-installation.json"

    /* Not on a Mac: there the group's folder stays when the app is deleted. */
    public static func settle() {
        #if os(iOS)
        guard let group = AppGroup.container else { return }
        settle(in: group)
        #endif
    }

    /* The items that open an account, each named without anything of its secret; nil for one that isn't there. */
    struct Stored: Codable, Equatable {
        var session: String?
        var device: String?
        var identity: String?

        var isEmpty: Bool { session == nil && device == nil && identity == nil }

        /* Some or all of `began`, and nothing else: a sign-in since then put another session here, and that one stays. */
        func isLeft(of began: Stored) -> Bool {
            (session == nil || session == began.session) && (device == nil || device == began.device) && (identity == nil || identity == began.identity)
        }

        /* Failed when any of them can't be read: the keychain is locked before the first unlock. */
        static func inKeychain() -> SharedKeychain.Lookup<Stored> {
            guard case .read(let session) = SharedKeychain.sessionLookup,
                  case .read(let device) = SharedKeychain.lookup(SharedKeychain.deviceAccount, as: SharedKeychain.Device.self),
                  case .read(let identity) = SharedKeychain.lookup(SharedKeychain.deviceIdentityAccount, as: SharedKeychain.DeviceIdentity.self)
            else { return .failed }
            return .read(Stored(session: session?.tag, device: device.map { digest($0.bundle) }, identity: identity?.deviceId))
        }

        private static func digest(_ text: String) -> String {
            SHA256.hash(data: Data(text.utf8)).prefix(12).map { String(format: "%02x", $0) }.joined()
        }
    }

    /* The session and the keys, all of them or it isn't done (`AccountWipe.clear`); then what notices were registered and named with. */
    private static func clearKeychain() -> Bool {
        guard SharedKeychain.deleteAccount() else { return false }
        PushNotifications.forget()
        return true
    }

    /* Whether the keychain was cleared. */
    @discardableResult
    static func settle(in group: URL, patience: TimeInterval = 2, stored: () -> SharedKeychain.Lookup<Stored> = Stored.inKeychain, clear: () -> Bool = clearKeychain) -> Bool {
        let owed = group.appendingPathComponent(owedFile)
        // Every start but the first ends here.
        guard isNew(group) || FileManager.default.fileExists(atPath: owed.path) else { return false }
        return locked(group.appendingPathComponent(lockFile), patience: patience) {
            let began = (try? Data(contentsOf: owed)).flatMap { try? JSONDecoder().decode(Stored.self, from: $0) }
            // Looked at again: another process may have been through here.
            guard isNew(group) || began != nil, case .read(let found?) = stored() else { return false }
            guard !found.isEmpty, began.map(found.isLeft) ?? true else {
                try? FileManager.default.removeItem(at: owed)
                return false
            }
            if began == nil { try? JSONEncoder().encode(found).write(to: owed, options: .atomic) }
            guard clear() else { return false }
            try? FileManager.default.removeItem(at: owed)
            return true
        } ?? false
    }

    /*
     * Nothing in the group's folder but what iOS makes with it (looked up in the 166 folders of two simulators, iOS 27) and the
     * two files above. False too when any of it can't be listed.
     */
    static func isNew(_ group: URL) -> Bool {
        func names(_ folder: URL) -> Set<String>? { (try? FileManager.default.contentsOfDirectory(atPath: folder.path)).map(Set.init) }
        guard let top = names(group), top.isSubset(of: [".com.apple.mobile_container_manager.metadata.plist", "Library", "File Provider Storage", lockFile, owedFile])
        else { return false }
        if top.contains("File Provider Storage"), names(group.appendingPathComponent("File Provider Storage"))?.isEmpty != true { return false }
        guard top.contains("Library") else { return true }
        let library = group.appendingPathComponent("Library")
        guard let inside = names(library), inside.isSubset(of: ["Caches", "Preferences"]) else { return false }
        // The group's own defaults would be in Preferences.
        return inside.allSatisfy { names(library.appendingPathComponent($0))?.isEmpty == true }
    }

    /* Held for a few reads and deletions, never across a wait: a start may block for it. Nil when it wasn't had in time. */
    private static func locked<T>(_ file: URL, patience: TimeInterval, _ body: () -> T) -> T? {
        let descriptor = open(file.path, O_RDWR | O_CREAT | O_CLOEXEC, 0o600)
        guard descriptor >= 0 else { return nil }
        defer { close(descriptor) }
        let deadline = Date(timeIntervalSinceNow: patience)
        while flock(descriptor, LOCK_EX | LOCK_NB) != 0 {
            guard errno == EWOULDBLOCK || errno == EINTR, Date() < deadline else { return nil }
            usleep(10_000)
        }
        return body()
    }
}
