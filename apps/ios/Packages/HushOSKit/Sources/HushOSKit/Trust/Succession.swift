import Foundation
import HushOSCore

/*
 * Following a contact to their new keys (docs/integrity-design.md, "What contacts see"). When
 * the keys the server serves for a pinned person differ from the pin, the changed-key warning
 * offers "Check again": only then is the whole chain fetched and checked link by link, by key
 * continuity; a chain that holds moves the pin to the new keys and says so quietly, and
 * anything else stays the changed-key warning. The link of a person's own upgrade to larger
 * keys comes with their keys, and is followed on sight (docs/identity-v3-design.md 2).
 */

/* What the server serves for a person now: from a lookup, a share's granter, a rotation's grantee or a share's grantee. */
public struct ServedContactKeys: Sendable, Equatable {
    public let keyVersion: UInt64?
    public let encryptionPublicKey: String
    public let signingPublicKey: String
    /* Absent from a version 1 identity (not upgraded yet). */
    public let mlDsaPublicKey: String?
    public let kemPublicKey: String?

    public init(keyVersion: UInt64?, encryptionPublicKey: String, signingPublicKey: String, mlDsaPublicKey: String?, kemPublicKey: String?) {
        self.keyVersion = keyVersion
        self.encryptionPublicKey = encryptionPublicKey
        self.signingPublicKey = signingPublicKey
        self.mlDsaPublicKey = mlDsaPublicKey
        self.kemPublicKey = kemPublicKey
    }
}

/* The decision for one pin against the served keys. */
public enum PinFollow: Sendable, Equatable {
    /* The served keys are the pinned ones. */
    case same
    /* A chain from the pinned keys to the served ones holds: the pin to keep from now on, and whether they replaced their keys on it. */
    case followed(ContactPin, replaced: Bool)
    /* Changed without a chain that holds (or from a pin that vouches for nothing): the changed-key warning. */
    case changed
}

/* Hex SHA-256 of a base64url public key, nil when it does not decode. */
func digestOf(_ publicKey: String?) -> String? {
    guard let publicKey, let bytes = try? base64urlDecode(value: publicKey) else { return nil }
    return keyDigest(publicKey: bytes)
}

extension ServedContactKeys {
    /* As the core compares them; no key version reads as 0, which never makes a succession. */
    var core: HushOSCore.ServedContactKeys {
        HushOSCore.ServedContactKeys(keyVersion: keyVersion ?? 0, encryptionPublicKey: encryptionPublicKey, signingPublicKey: signingPublicKey,
                                     mlDsaPublicKey: mlDsaPublicKey, kemPublicKey: kemPublicKey)
    }

    /* The four keys in full, as a pin is made of them; nil for an identity that has not upgraded. */
    var full: ServedKeys? {
        guard let mlDsaPublicKey, let kemPublicKey else { return nil }
        return ServedKeys(keyVersion: keyVersion ?? 0, encryptionPublicKey: encryptionPublicKey, signingPublicKey: signingPublicKey,
                          mlDsaPublicKey: mlDsaPublicKey, kemPublicKey: kemPublicKey)
    }
}

extension ContactPin {
    /*
     * What this pin says about the keys served now: the core's `compare_pin` (packages/drive's
     * `comparePin`). Same for a verified or first-seen pin whose four keys are served; recheck for a
     * legacy pin over the same classical keys; succession from a verified or first-seen pin to keys
     * at a higher version; changed otherwise.
     */
    public func compare(_ served: ServedContactKeys) -> PinComparison {
        comparePin(pin: keys, served: served.core)
    }

    /* Whether asking the server for a chain is worth it: a version 3 pin, and a newer identity served. */
    public func mayFollow(_ served: ServedContactKeys) -> Bool { compare(served) == .succession }

    /*
     * A version 3 pin of the served keys, as comparing words writes it: the X25519 and Ed25519
     * keys, the digests of the ML-DSA and ML-KEM keys, and the version 3 fingerprint over all four.
     */
    static func of(_ served: ServedContactKeys, userId: String, email: String, name: String, pinnedAt: String) throws -> ContactPin {
        guard let mlDsa = served.mlDsaPublicKey, let kem = served.kemPublicKey else { throw ContactError.notUpgraded(name.isEmpty ? email : name) }
        let mlDsaBytes = try base64urlDecode(value: mlDsa)
        let kemBytes = try base64urlDecode(value: kem)
        let print = try identityFingerprintOfKeys(
            encryptionPublicKey: try base64urlDecode(value: served.encryptionPublicKey),
            signingPublicKey: try base64urlDecode(value: served.signingPublicKey), mlDsaPublicKey: mlDsaBytes, kemPublicKey: kemBytes
        )
        var pin = ContactPin(userId: userId, email: email, name: name, encryptionPublicKey: served.encryptionPublicKey,
                             signingPublicKey: served.signingPublicKey, fingerprint: print, pinnedAt: pinnedAt,
                             kemPublicKeyHash: keyDigest(publicKey: kemBytes))
        pin.mlDsaPublicKeyHash = keyDigest(publicKey: mlDsaBytes)
        pin.keyVersion = served.keyVersion
        return pin
    }

    /*
     * The decision, given the links the server returned: the core's `contact_follow`, which follows
     * them from this pin to exactly the four served keys and says whether the person replaced their
     * keys on the way or only had them upgraded to larger ones (docs/identity-v3-design.md 2). A
     * replacement is noted for People to say; an upgrade only for the contact's details.
     */
    public func follow(_ served: ServedContactKeys, links: [IdentityLink], at now: Date = Date()) -> PinFollow {
        if compare(served) == .same { return .same }
        guard served.keyVersion != nil, let full = served.full,
              let moved = contactFollow(userId: userId, pin: keys, previousSigningKeys: previousSigningKeys ?? [], replacedKeys: (replacedKeys ?? []).map(\.core),
                                        served: full, links: links)
        else { return .changed }
        var next = replacing(moved.pin)
        next.previousSigningKeys = moved.previousSigningKeys
        next.replacedKeys = moved.replacedKeys.map(ReplacedIdentity.init)
        let day = ISO8601DateFormatter().string(from: now)
        if moved.replaced { next.keysReplacedAt = day } else { next.keysUpgradedAt = day }
        // What this person shared with them still holds the old keys: every client re-seals it (synced, as the web's pin has it).
        next.resealShares = true
        return .followed(next, replaced: moved.replaced)
    }

    /* When they last changed their keys, by a replacement or an upgrade: for the contact's details. */
    public var keysChangedAt: Date? { [keysReplacedAt, keysUpgradedAt].compactMap(parseDate).max() }
}

/* The link of a person's own upgrade to larger keys, as the server serves it beside them (`UpgradeLink`). */
public struct ServedUpgrade: Codable, Sendable, Hashable {
    public let oldKeyVersion: UInt64
    public let newKeyVersion: UInt64
    public let signingPublicKey: String
    public let oldEncryptionPublicKey: String
    public let oldMlDsaPublicKey: String
    public let newEncryptionPublicKey: String
    public let newMlDsaPublicKey: String
    public let newKemPublicKey: String
    public let signature: String

    public init(_ link: UpgradeLink) {
        oldKeyVersion = link.oldKeyVersion
        newKeyVersion = link.newKeyVersion
        signingPublicKey = link.signingPublicKey
        oldEncryptionPublicKey = link.oldEncryptionPublicKey
        oldMlDsaPublicKey = link.oldMlDsaPublicKey
        newEncryptionPublicKey = link.newEncryptionPublicKey
        newMlDsaPublicKey = link.newMlDsaPublicKey
        newKemPublicKey = link.newKemPublicKey
        signature = link.signature
    }

    /* As a lookup's reply holds it; nil when there is none, or it doesn't read. */
    init?(json: Any?) {
        guard let json = json as? [String: Any], let data = try? JSONSerialization.data(withJSONObject: json),
              let link = try? JSONDecoder().decode(Self.self, from: data) else { return nil }
        self = link
    }

    var core: UpgradeLink {
        UpgradeLink(oldKeyVersion: oldKeyVersion, newKeyVersion: newKeyVersion, signingPublicKey: signingPublicKey,
                    oldEncryptionPublicKey: oldEncryptionPublicKey, oldMlDsaPublicKey: oldMlDsaPublicKey,
                    newEncryptionPublicKey: newEncryptionPublicKey, newMlDsaPublicKey: newMlDsaPublicKey, newKemPublicKey: newKemPublicKey,
                    signature: signature)
    }
}

extension Contact {
    var served: ServedContactKeys {
        ServedContactKeys(keyVersion: keyVersion, encryptionPublicKey: encryptionPublicKey, signingPublicKey: signingPublicKey,
                          mlDsaPublicKey: mlDsaPublicKey, kemPublicKey: kemPublicKey)
    }
}

extension ServedIdentity {
    var served: ServedContactKeys {
        ServedContactKeys(keyVersion: keyVersion, encryptionPublicKey: encryptionPublicKey, signingPublicKey: signingPublicKey,
                          mlDsaPublicKey: mlDsaPublicKey, kemPublicKey: kemPublicKey)
    }
}

extension SharedWithMeView.Granter {
    var served: ServedContactKeys {
        ServedContactKeys(keyVersion: keyVersion, encryptionPublicKey: encryptionPublicKey, signingPublicKey: signingPublicKey ?? "",
                          mlDsaPublicKey: mlDsaPublicKey, kemPublicKey: kemPublicKey)
    }
}

/*
 * People whose keys this person followed along a succession, whose shares still hold the old
 * keys: the next upgrade pass seals them again to the pin's keys, then lets them go. Kept on
 * this phone, in `state/` (out of backups, wiped on sign-out).
 */
enum ResealTo {
    static let file = "reseal-to.json"
    private static let lock = NSLock()

    /*
     * Each request carries the generation it was made at, so a pass acknowledges only what it read before it began: one
     * made again meanwhile (another Continue, to keys that pass never saw) outlives that pass.
     */
    private struct Stored: Codable {
        var next: UInt64 = 0
        var to: [String: UInt64] = [:]
    }

    /* As stored; the list an earlier build kept reads as generation 0, which any later request is above. */
    private static func read() -> Stored {
        if let stored = Unbacked.read(Stored.self, file) { return stored }
        let list = Unbacked.read([String].self, file) ?? []
        return Stored(to: Dictionary(list.map { ($0.lowercased(), 0) }, uniquingKeysWith: { first, _ in first }))
    }

    static func add(_ userId: String) {
        lock.withLock {
            var stored = read()
            stored.next += 1
            stored.to[userId.lowercased()] = stored.next
            Unbacked.write(stored, file)
        }
    }

    /* Who is owed a re-seal, with the generation of the latest request: what a pass reads before it begins. */
    static var requests: [String: UInt64] { lock.withLock { read().to } }

    static var all: Set<String> { Set(requests.keys) }

    static func contains(_ userId: String) -> Bool { all.contains(userId.lowercased()) }

    /* Acknowledges the requests a pass read: one made again since, at a later generation, stays. */
    static func acknowledge(_ done: [String: UInt64]) {
        guard !done.isEmpty else { return }
        lock.withLock {
            var stored = read()
            for (id, generation) in done where stored.to[id] == generation { stored.to[id] = nil }
            Unbacked.write(stored, file)
        }
    }

    /* Forgets these requests whatever their generation (tests). */
    static func remove(_ userIds: Set<String>) {
        guard !userIds.isEmpty else { return }
        lock.withLock {
            var stored = read()
            for id in userIds { stored.to[id.lowercased()] = nil }
            Unbacked.write(stored, file)
        }
    }
}

/*
 * Which followed successions this person has since compared words for, on this phone: the pin
 * keeps `keysReplacedAt` (every client agrees on it), and the quiet notice in People goes once
 * the new words were checked here.
 */
public enum ReplacedKeysSeen {
    static let file = "replaced-keys-seen.json"

    static func key(_ pin: ContactPin) -> String { "\(pin.userId.lowercased())|\(pin.signingPublicKey)" }

    public static func acknowledge(_ pin: ContactPin) {
        var seen = Set(Unbacked.read([String].self, file) ?? [])
        seen.insert(key(pin))
        Unbacked.write(Array(seen).sorted(), file)
    }

    /* A pin that followed a succession whose new words haven't been compared on this phone. */
    public static func notice(_ pin: ContactPin) -> Bool {
        guard pin.keysReplacedAt != nil, pin.verified else { return false }
        return !(Unbacked.read([String].self, file) ?? []).contains(key(pin))
    }
}
