import Foundation
import HushOSCore

/*
 * The key this phone made its photo codes with, for the day the account key is replaced (docs/photos-design.md 5.2): then a
 * photo sent before is still known, and not sent again. In the keychain like the device key: replacing the account key ends
 * every session, so it outlives one, and goes at sign-out.
 *
 * Only what was derived from the account key for this is kept, by the account key's version. The record is given a key once the
 * account has a newer one, never before.
 */
struct PhotoCodeKeys: Codable, Equatable {
    struct Key: Codable, Equatable {
        let version: UInt64
        let key: Data
    }

    let userId: String
    let origin: String
    private(set) var keys: [Key] = []

    init(_ session: SharedKeychain.Session) { (userId, origin) = (session.userId.lowercased(), session.origin) }

    /* Not over a newer one: what this phone has read of the account may be older than what it knew. */
    mutating func remember(_ key: Key) {
        guard keys.allSatisfy({ $0.version < key.version }) else { return }
        keys = (keys + [key]).suffix(8)
    }

    /* Those of the account keys before `now`. */
    func before(_ now: Key) -> [Data] { keys.filter { $0.version < now.version && $0.key != now.key }.map(\.key) }

    mutating func drop(_ given: [Data]) { keys.removeAll { given.contains($0.key) } }
}

/*
 * Where they are kept, and the account key as this phone remembers it, with its version. A test hands in its own. A write is
 * one step with the look that `session` is still signed in here, so never after a wipe; then nothing is written.
 */
struct PhotoCodeStore: Sendable {
    var account: @Sendable () throws -> (version: UInt64, key: Data)?
    var read: @Sendable () -> PhotoCodeKeys?
    var write: @Sendable (_ session: SharedKeychain.Session, _ change: () throws -> PhotoCodeKeys) async throws -> Void

    static let keychain = PhotoCodeStore(
        account: {
            guard let device = try SharedKeychain.device?.open() else { return nil }
            return (device.bundle.keyVersion, try deviceRestore(bundle: device.bundle, deviceKey: device.key))
        },
        read: { SharedKeychain.read(SharedKeychain.photoCodesAccount, as: PhotoCodeKeys.self) },
        write: { session, change in try await AccountWipe.ifHere(session) { try SharedKeychain.write(SharedKeychain.photoCodesAccount, change()) } }
    )

    func kept(for session: SharedKeychain.Session) -> PhotoCodeKeys {
        let empty = PhotoCodeKeys(session)
        guard let kept = read(), kept.userId == empty.userId, kept.origin == empty.origin else { return empty }
        return kept
    }

    func change(for session: SharedKeychain.Session, _ change: (inout PhotoCodeKeys) -> Void) async throws {
        var next = kept(for: session)
        change(&next)
        guard next != kept(for: session) else { return }
        // Made again on what is there then: another process may have written meanwhile.
        try await write(session) {
            var kept = kept(for: session)
            change(&kept)
            return kept
        }
    }
}

extension Vault {
    /* The key of the codes made here now; nil where this phone remembers another account key than this vault has open. */
    private func photoCodeKey() throws -> PhotoCodeKeys.Key? {
        guard let account = try photoCodes.account(), account.key == (try unlockAccount()) else { return nil }
        return PhotoCodeKeys.Key(version: account.version, key: try photoTagKey(owner: PhotoOwner(userId: session.userId, accountKey: account.key)))
    }

    /*
     * The keys this account's photos may be coded with besides its present one, by the record and by this phone, which
     * remembers its present one for later. nil where HushOS didn't say: without them a whole library would be fetched to compare it.
     */
    func photoKeysBefore() async throws -> [Data]? {
        guard let now = try photoCodeKey() else { return nil }
        try await photoCodes.change(for: session) { $0.remember(now) }
        // What the record doesn't take now counts here all the same, and is offered again.
        do { try await handOverPhotoKeys() } catch { try Task.checkCancellation() }
        let reading = try await readBackup()
        guard [.ready, .new].contains(reading.state()) else { return nil }
        let recorded = reading.photoKeys()
        return (recorded + photoCodes.kept(for: session).before(now).filter { !recorded.contains($0) }).filter { $0 != now.key }
    }

    /*
     * Gives the record the keys this phone knows from before the account's present one, and forgets them once it has them.
     * Without a record, or room in it, they stay here.
     */
    private func handOverPhotoKeys() async throws {
        guard let now = try photoCodeKey() else { return }
        let before = photoCodes.kept(for: session).before(now)
        guard !before.isEmpty, try await recordPhotoKeys(before, now: now.key) == .saved else { return }
        try await photoCodes.change(for: session) { $0.drop(before) }
    }

    /* The same after a sync, for a phone that replaced the account key and backs nothing up itself: until HushOS has answered once. */
    public func settlePhotoKeys() async {
        guard !photoKeysSettled else { return }
        do {
            try await handOverPhotoKeys()
            photoKeysSettled = true
        } catch {}
    }
}
