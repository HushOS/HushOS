import Foundation

/*
 * HushOS deleted from an iPhone and installed again starts signed out. iOS deletes the group's folder with the app and leaves
 * the keychain, so the new installation found the session and the keys of the one that was deleted.
 *
 * This only decides; what the keychain kept goes as an ordinary wipe that is owed (`OwedWipe`, `AccountWipe`). In two steps:
 * - `note`, first of all in every process that can be the first: a folder that holds nothing but what iOS puts there gets a
 *   word that says so, before anything of ours is made in it. Without that word (it couldn't be written, or the folder isn't
 *   certainly new) the person stays signed in: an update never signs anybody out.
 * - `settle`, before anything opens, under the lock a sign-in takes: the wipe is written down and the word goes. While the
 *   keychain can't be read, or the wipe can't be written down, the word stays, nothing is deleted, and nobody's account opens
 *   (`SharedKeychain.inUse`); the next start asks again. A sign-in takes the word away as it claims the phone
 *   (`AccountStore.claim`), so no session made since is ever taken for the deleted installation's.
 */
public enum NewInstallation {
    /* Empty, and beside `local`, whose files a start makes whatever it found: one cut short leaves the next its answer. */
    static let word = "new-installation"

    /* Not on a Mac: there the group's folder stays when the app is deleted. */
    public static func note() {
        #if os(iOS)
        if let group = AppGroup.container { note(in: group) }
        #endif
    }

    static func note(in group: URL) {
        guard isNew(group) else { return }
        let file = group.appendingPathComponent(word)
        if FileManager.default.createFile(atPath: file.path, contents: nil) { Unbacked.exclude(file) }
    }

    /* Whether the word stands: a look for one file, so a start that has nothing to settle doesn't wait. */
    public static var unsettled: Bool { AccountStore.shared.isNew }

    /* Whether it is known what this installation found: false while the word stands. */
    @discardableResult
    public static func settle() async -> Bool { await settle(.shared) }

    static func settle(_ store: AccountStore, patience: Duration = .seconds(5), left: @Sendable () -> SharedKeychain.Lookup<OwedWipe> = leftInKeychain) async -> Bool {
        guard store.isNew else { return true }
        return await SessionLock.hold(patience: patience) { _ in
            // Looked at again: another process may have settled it, or somebody signed in.
            guard store.isNew else { return true }
            guard case .read(let owed) = left() else { return false }
            if let owed, !store.owe(owed) { return false }
            store.isNoLongerNew()
            return true
        } ?? false
    }

    /* The wipe owed to what the deleted installation left: its session, or its keys alone; nil for neither. Failed when any of them can't be read. */
    private static func leftInKeychain() -> SharedKeychain.Lookup<OwedWipe> {
        guard case .read(let session) = SharedKeychain.sessionLookup,
              case .read(let device) = SharedKeychain.lookup(SharedKeychain.deviceAccount, as: SharedKeychain.DeviceItem.self),
              case .read(let identity) = SharedKeychain.lookup(SharedKeychain.deviceIdentityAccount, as: SharedKeychain.DeviceIdentity.self)
        else { return .failed }
        return .read(owed(session: session, keys: device != nil || identity != nil))
    }

    static func owed(session: SharedKeychain.Session?, keys: Bool) -> OwedWipe? { session.map { OwedWipe($0) } ?? (keys ? .nobodys : nil) }

    /*
     * Nothing in the group's folder but what iOS makes with it (looked up in the 166 folders of two simulators, iOS 27).
     * False too when any of it can't be listed.
     */
    static func isNew(_ group: URL) -> Bool {
        func names(_ folder: URL) -> Set<String>? { (try? FileManager.default.contentsOfDirectory(atPath: folder.path)).map(Set.init) }
        guard let top = names(group), top.isSubset(of: [".com.apple.mobile_container_manager.metadata.plist", "Library", "File Provider Storage"]) else { return false }
        if top.contains("File Provider Storage"), names(group.appendingPathComponent("File Provider Storage"))?.isEmpty != true { return false }
        guard top.contains("Library") else { return true }
        let library = group.appendingPathComponent("Library")
        guard let inside = names(library), inside.isSubset(of: ["Caches", "Preferences"]) else { return false }
        // The group's own defaults would be in Preferences.
        return inside.allSatisfy { names(library.appendingPathComponent($0))?.isEmpty == true }
    }
}
