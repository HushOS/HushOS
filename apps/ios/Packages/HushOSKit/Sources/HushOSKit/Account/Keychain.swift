import Foundation
import CryptoKit
import Security
import Synchronization
@_exported import HushOSCore

/*
 * What the app leaves for the extensions in the shared keychain (the app group
 * is the access group): the session, the remembered device that opens the
 * account key, and which HushOS the device talks to. The extensions read it;
 * the sign-in sheet inside Files writes it too.
 */
public enum SharedKeychain {
    /*
     * The app group, which is also the keychain's access group (an app group serves as one on iOS, so
     * the keychain-access-groups entitlement isn't what the items are kept under): `AppGroup.current`,
     * the build's APP_GROUP_ID unless a sideloading tool's profile granted the team's own group.
     */
    public static var accessGroup: String { AppGroup.current }
    public static let service = "com.hushos.files"
    public static let sessionAccount = "session"
    public static let deviceAccount = "device"
    public static let configAccount = "config"
    /* The device key (docs/devices-design.md): survives sign-in, lock and a session ending; goes on sign-out. */
    public static let deviceIdentityAccount = "device-identity"
    /* The key this phone's list of backed-up photos keeps their fingerprints under (PhotoList); goes with the account. */
    static let photoListAccount = "photo-list"

    public struct Session: Codable, Sendable, Hashable {
        public let origin: String
        public let token: String
        public let userId: String
        public init(origin: String, token: String, userId: String) {
            self.origin = origin
            self.token = token
            self.userId = userId
        }

        /*
         * This session, named without its secret: what a refusal (a 401) carries of the session it
         * was sent under, so the app can tell the session in use ending from an old one's late answer.
         */
        public var tag: String {
            SHA256.hash(data: Data((origin + "\n" + userId + "\n" + token).utf8)).prefix(12).map { String(format: "%02x", $0) }.joined()
        }
    }

    /* The bundle in the core's JSON form and the device key in base64url. */
    public struct Device: Codable, Sendable, Equatable {
        public let bundle: String
        public let deviceKey: String
        public init(memory: DeviceMemory) {
            bundle = rememberedDeviceToJson(bundle: memory.bundle)
            deviceKey = base64urlEncode(bytes: memory.deviceKey)
        }
        public func open() throws -> (bundle: RememberedDevice, key: Data) {
            (try rememberedDeviceFromJson(json: bundle), try base64urlDecode(value: deviceKey))
        }
    }

    /*
     * The `device` item, in one of two shapes: the pair as it is, or sealed as a whole under the app lock's key (AppLock), which its
     * shape alone says.
     */
    public enum DeviceItem: Codable, Sendable, Equatable {
        case open(Device)
        case locked(LockedDevice)

        private enum Keys: String, CodingKey { case lock, sealed }

        public init(from decoder: any Decoder) throws {
            if let device = try? Device(from: decoder) { self = .open(device); return }
            let item = try decoder.container(keyedBy: Keys.self)
            self = .locked(LockedDevice(lock: try item.decode(String.self, forKey: .lock), salt: nil, sealed: try item.decode(String.self, forKey: .sealed)))
        }

        public func encode(to encoder: any Encoder) throws {
            switch self {
            case .open(let device): try device.encode(to: encoder)
            case .locked(let locked):
                var item = encoder.container(keyedBy: Keys.self)
                try item.encode(locked.lock, forKey: .lock)
                try item.encode(locked.sealed, forKey: .sealed)
            }
        }

        var open: Device? { if case .open(let device) = self { device } else { nil } }
        var locked: LockedDevice? { if case .locked(let locked) = self { locked } else { nil } }
    }

    /*
     * This installation's device key: the seed the core made, the device row it belongs to,
     * the account, and the digest of the email it was made for (never the address). Kept as
     * the other items are (after first unlock, this device only), so a restored backup is a
     * new device. The Files extensions share it: the app and its extensions are one device.
     */
    public struct DeviceIdentity: Codable, Sendable, Equatable {
        public let userId: String
        public let emailHash: String
        public let deviceId: String
        public let seed: String
        public init(userId: String, emailHash: String, deviceId: String, seed: String) {
            self.userId = userId
            self.emailHash = emailHash
            self.deviceId = deviceId
            self.seed = seed
        }
    }

    public struct Config: Codable, Sendable, Equatable {
        public let origin: String
        public init(origin: String) { self.origin = origin }
    }

    /*
     * On a Mac, the data protection keychain is asked for by name: without it an item goes to the login
     * keychain, where the access group and "this device only" mean nothing. iOS has no other.
     */
    static func query(_ account: String) -> [String: Any] {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecAttrAccessGroup as String: accessGroup,
        ]
        #if os(macOS)
        query[kSecUseDataProtectionKeychain as String] = true
        #endif
        return query
    }

    public static func read<T: Decodable>(_ account: String, as type: T.Type) -> T? {
        var query = query(account)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: AnyObject?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess, let data = result as? Data else {
            return nil
        }
        return try? JSONDecoder().decode(type, from: data)
    }

    /*
     * Replaced in place, never deleted and added again: the app and its extensions read the same
     * items, and a reader between a delete and an add found no session (the Files extension then
     * refused as signed out). An item that isn't there yet is added; one another process added
     * meanwhile is updated.
     */
    public static func write<T: Encodable>(_ account: String, _ value: T) throws {
        let data = try JSONEncoder().encode(value)
        let base = query(account)
        let changes: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        var status = SecItemUpdate(base as CFDictionary, changes as CFDictionary)
        if status == errSecItemNotFound {
            status = SecItemAdd(base.merging(changes) { $1 } as CFDictionary, nil)
            if status == errSecDuplicateItem { status = SecItemUpdate(base as CFDictionary, changes as CFDictionary) }
        }
        if status != errSecSuccess { throw NSError(domain: NSOSStatusErrorDomain, code: Int(status)) }
        if account == sessionAccount { moved() }
    }

    /*
     * What the app does once the session in use may be another through this process: one was stored or deleted, or a verdict on it
     * was heard (`SessionVerdicts`). Set as the app starts. What another process does the app finds out itself (`checkAccount`).
     */
    public static func onMove(_ move: @escaping @Sendable () -> Void) { sessionMoved.withLock { $0 = move } }
    private static let sessionMoved = Mutex<@Sendable () -> Void>({})
    static func moved() { sessionMoved.withLock { $0 }() }

    /* Whether it is gone: false when the keychain refused, and the item can be read again. */
    @discardableResult
    public static func delete(_ account: String) -> Bool {
        defer { if account == sessionAccount { moved() } }
        return [errSecSuccess, errSecItemNotFound].contains(SecItemDelete(query(account) as CFDictionary))
    }

    /*
     * The session and the keys that open its account: a sign-out's first step. Whether they are all gone. Signing out removes
     * this device on the server; its key goes too, so the next sign-in is a new device.
     */
    @discardableResult
    public static func deleteAccount() -> Bool {
        ![sessionAccount, deviceAccount, deviceIdentityAccount, photoListAccount].map { delete($0) }.contains(false)
    }

    public static var session: Session? { read(sessionAccount, as: Session.self) }

    /* The photo list's key, and whose it is: no other account compares anything by it. */
    struct PhotoListKey: Codable, Sendable, Equatable {
        let owner: AccountOwner
        let key: Data
    }

    /*
     * Random, made here the first time and never replaced. Only while `session`'s account is the one signed in, looked at under
     * the lock its wipe takes: a finder that outlived a sign-out would put a key back on the phone. Thrown where that, or what
     * the keychain holds, can't be told (locked before the first unlock): a new key would make the list be read again.
     */
    static func photoListKey(for session: Session, store: AccountStore = .shared, stored: @escaping @Sendable () -> Lookup<Session> = { sessionLookup },
                             held: @Sendable () -> Lookup<PhotoListKey> = { lookup(photoListAccount, as: PhotoListKey.self) },
                             keep: @Sendable (PhotoListKey) throws -> Void = { try write(photoListAccount, $0) }) async throws -> Data {
        let owner = AccountOwner(session)
        @Sendable func mine() throws -> Data? {
            guard case .read(let found) = held() else { throw Mirror.PhotosUnkept() }
            return found?.owner == owner && found?.key.count == 32 ? found?.key : nil
        }
        if let key = try mine() { return key }
        let made = PhotoListKey(owner: owner, key: try randomBytes(length: 32))
        // Another process may have made one meanwhile, and that one counts.
        guard try await AccountWipe.ifHere(session, store: store, stored: stored, write: { if try mine() == nil { try keep(made) } }) == true,
              let key = try mine() else { throw Mirror.PhotosUnkept() }
        return key
    }

    /*
     * The session (or any item) as the keychain answers, telling no item (nobody signed in) from a read that failed (locked
     * before the first unlock, the keychain busy): `nil` inside `.read` when there is none.
     */
    public enum Lookup<T: Sendable>: Sendable {
        case read(T?)
        case failed
    }
    public static var sessionLookup: Lookup<Session> { lookup(sessionAccount, as: Session.self) }
    static func lookup<T: Decodable & Sendable>(_ account: String, as type: T.Type) -> Lookup<T> {
        var query = query(account)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return .read(nil) }
        guard status == errSecSuccess, let data = result as? Data, let found = try? JSONDecoder().decode(type, from: data) else { return .failed }
        return .read(found)
    }
    public static var config: Config? { read(configAccount, as: Config.self) }
    public static var deviceIdentity: DeviceIdentity? { read(deviceIdentityAccount, as: DeviceIdentity.self) }
}
