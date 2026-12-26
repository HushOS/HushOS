import Foundation
import LocalAuthentication
import Security

/* What asking the phone for a lock key came to. */
public enum LockKeyRead: Sendable {
    case key(Data)
    /* Said no, too many tries, or the phone couldn't ask just now: asked again when the person wants to. */
    case refused
    /* The passcode was turned off since, which deletes the key for good, or it was lost: only a sign-in goes on. */
    case gone
}

/*
 * The lock keys: random, one keychain item each, which the phone gives up only right after its own check (Face ID, Touch ID or the
 * passcode) and which is deleted with the passcode. Kept in the app's own keychain group, not the shared one, so no extension
 * can read or ask for them. LockKeystore is Android's.
 */
public enum LockKeychain {
    private static let service = "com.hushos.app-lock"
    private static let made = MadeHere()

    private static func query(_ id: String?) -> [String: Any] {
        var query: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service]
        if let id { query[kSecAttrAccount as String] = id }
        #if os(macOS)
        query[kSecUseDataProtectionKeychain as String] = true
        #endif
        return query
    }

    /* Whether the phone has a passcode to ask with. */
    public static var canAsk: Bool { LAContext().canEvaluatePolicy(.deviceOwnerAuthentication, error: nil) }

    /* A new key, stored; nil where the keychain refused. Read back through the check before anything is sealed under it. */
    public static func make() -> String? {
        let id = UUID().uuidString.lowercased()
        guard let key = try? randomBytes(length: 32),
              let guarded = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly, .userPresence, nil) else { return nil }
        made.insert(id)
        var item = query(id).merging([kSecValueData as String: key, kSecAttrAccessControl as String: guarded]) { $1 }
        guard let own = ownGroup() else { return nil }
        #if !targetEnvironment(simulator)
        item[kSecAttrAccessGroup as String] = own
        #endif
        return SecItemAdd(item as CFDictionary, nil) == errSecSuccess ? id : nil
    }

    /*
     * The group only the app itself is in: its team's prefix and its own id, whichever team signed it. The prefix is read off an
     * item kept nowhere in particular, which goes at once. A simulator's app has no such group.
     */
    private static func ownGroup() -> String? {
        let probe = query("probe-" + UUID().uuidString)
        var result: AnyObject?
        guard let app = Bundle.main.bundleIdentifier,
              SecItemAdd(probe.merging([kSecValueData as String: Data([0]), kSecReturnAttributes as String: true]) { $1 } as CFDictionary, &result) == errSecSuccess,
              let group = (result as? [String: Any])?[kSecAttrAccessGroup as String] as? String else { return nil }
        SecItemDelete(probe as CFDictionary)
        return group.split(separator: ".").first.map { "\($0).\(app)" }
    }

    /* The lock key `id`, once the phone checked whoever holds it. `reason`: said in the passcode's prompt. */
    public static func read(_ id: String, reason: String) async -> LockKeyRead {
        await withCheckedContinuation { done in
            // The call waits for the person, so it has a thread of its own.
            DispatchQueue.global(qos: .userInitiated).async {
                let context = LAContext()
                context.localizedReason = reason
                var asked = query(id)
                asked[kSecReturnData as String] = true
                asked[kSecUseAuthenticationContext as String] = context
                var result: AnyObject?
                let status = SecItemCopyMatching(asked as CFDictionary, &result)
                switch status {
                case errSecSuccess: done.resume(returning: (result as? Data).map(LockKeyRead.key) ?? .gone)
                case errSecItemNotFound: done.resume(returning: .gone)
                default: done.resume(returning: .refused)
                }
            }
        }
    }

    /* As the app starts, before anything stores the pair. */
    public static func sweep() {
        AppLock.shared.sweep(ofEarlierRuns()) { SecItemDelete(query($0) as CFDictionary) }
    }

    private static func ofEarlierRuns() -> Set<String> {
        let context = LAContext()
        context.interactionNotAllowed = true
        var all = query(nil)
        all[kSecReturnAttributes as String] = true
        all[kSecMatchLimit as String] = kSecMatchLimitAll
        all[kSecUseAuthenticationContext as String] = context
        var result: AnyObject?
        guard SecItemCopyMatching(all as CFDictionary, &result) == errSecSuccess, let items = result as? [[String: Any]] else { return [] }
        return Set(items.compactMap { $0[kSecAttrAccount as String] as? String }).subtracting(made.all)
    }

    /* Made by this process: one may be on its way into the item that will name it. */
    private final class MadeHere: @unchecked Sendable {
        private let lock = NSLock()
        private var ids: Set<String> = []
        func insert(_ id: String) { lock.withLock { _ = ids.insert(id) } }
        var all: Set<String> { lock.withLock { ids } }
    }
}
