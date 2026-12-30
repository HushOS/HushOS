import Foundation
import HushOSCore

/* A person as `POST /api/auth/contacts/lookup` describes them. */
public struct Contact: Sendable, Equatable {
    public let userId: String
    public let name: String
    public let email: String
    /* Raised by each succession. */
    public var keyVersion: UInt64? = nil
    /* 1 until they sign in after the post-quantum release, 2 after, 3 once upgraded to larger keys. */
    public let identityVersion: Int
    public let encryptionPublicKey: String
    public let signingPublicKey: String
    public let mlDsaPublicKey: String?
    public let kemPublicKey: String?
    public let keysSignature: String?
    /* The link from the keys they had before their upgrade; none from somebody who hasn't upgraded. */
    public var upgrade: ServedUpgrade? = nil
    /*
     * Whether their identity is version 2 or 3 and its keys statement holds: both signing keys signed
     * all four public keys. The only kind words can be compared over; not by itself a reason to
     * trust anyone, which only the words are.
     */
    public let upgraded: Bool
    /* Ten groups of four hex digits over all four public keys (fingerprint version 3); nil until they upgraded. */
    public let fingerprint: String?
}

/* An identity a pin moved on from (`replacedKeys`): the core's `ReplacedKeys`, as the settings document stores it. */
public struct ReplacedIdentity: Codable, Sendable, Hashable {
    public let keyVersion: UInt64
    public let signingPublicKey: String
    /* Hex SHA-256, as the pin's own. */
    public let mlDsaPublicKeyHash: String

    init(_ keys: ReplacedKeys) {
        (keyVersion, signingPublicKey, mlDsaPublicKeyHash) = (keys.keyVersion, keys.signingPublicKey, keys.mlDsaPublicKeyHash)
    }

    var core: ReplacedKeys { ReplacedKeys(keyVersion: keyVersion, signingPublicKey: signingPublicKey, mlDsaPublicKeyHash: mlDsaPublicKeyHash) }
}

/* What a pin keeps of a contact, as the settings document stores it. */
public struct ContactPin: Codable, Sendable, Identifiable, Hashable {
    public let userId: String
    public let email: String
    public let name: String
    public let encryptionPublicKey: String
    public let signingPublicKey: String
    public var fingerprint: String
    public let pinnedAt: String
    /* Hex SHA-256 of their ML-KEM key. */
    public var kemPublicKeyHash: String?
    /* Hex SHA-256 of their ML-DSA key: a pin is version 3 exactly when it has one, and only a version 3 pin trusts anything. */
    public var mlDsaPublicKeyHash: String? = nil
    /* The identity key version the pin is at, so a later change is followed along the succession chain from here; absent on older pins. */
    public var keyVersion: UInt64? = nil
    /* Signing keys this person used before, vouched for by a succession chain the pin followed: what they signed then is still theirs. */
    public var previousSigningKeys: [String]? = nil
    /* When the pin last followed a succession rather than a words check: People says so until the words are compared again. */
    public var keysReplacedAt: String? = nil
    /* When the pin last followed the contact's own upgrade to larger keys: only their details say so. */
    public var keysUpgradedAt: String? = nil
    /* Each identity the pin moved on from, by key version: whose keys an old record's signer had (the core's `contact_keys_at`). */
    public var replacedKeys: [ReplacedIdentity]? = nil
    /*
     * Set when the pin followed a succession: what this person shared with them still holds the
     * old keys and waits to be sealed to the new ones (the web clears it once it has). Synced, and
     * written only when set, so a save from here never clears another client's.
     */
    public var resealShares: Bool? = nil
    /*
     * The group the pin was trusted through ("Trust as Acme does"), the web's `trustedVia`: the
     * group's word for these keys, not a words check. Kept when the pin follows a succession,
     * cleared when the words are compared again. Group verdicts ask the successor's consent of links
     * from such a pin, and no member is admitted from one (docs/groups-design.md 2.8).
     */
    public var trustedVia: String? = nil
    /* Where this person was first met ("added", "shared-with-me", "family"): informational, read by no rule. */
    public var firstSeen: String? = nil
    public var id: String { userId }
}

/* A share as the owner sees it. */
public struct ShareView: Codable, Sendable, Identifiable, Hashable {
    public struct Grantee: Codable, Sendable, Hashable {
        public let id: String
        public let name: String
        public let email: String
    }
    public let id: String
    public let role: String
    public let keyEpoch: UInt64
    public let createdAt: String
    public let suite: Int?
    public let grantee: Grantee
    /* In a family folder: who made it (it outlives them), or nil. */
    public var sharedById: String? = nil
    /* In a family folder: its record's digest, as the folder's list holds it. */
    public var recordDigest: String? = nil
    /* In a family folder: its record as served, which an end or a role change derives the digest from. */
    public var record: SharedWithMeView.Record? = nil
}

/*
 * What somebody may do with a share or link of a folder, by who made it: nil for nobody any more, whose account is gone. In
 * a family it is its maker's to change, and theirs or a manager's to end; the server judges.
 */
public struct ShareRights: Sendable {
    let me: String
    let inFamily: Bool
    let manager: Bool

    public func mayChange(madeBy id: String?) -> Bool { !inFamily || id?.lowercased() == me.lowercased() }
    public func mayEnd(madeBy id: String?) -> Bool { mayChange(madeBy: id) || manager }
}

struct SharesListResponse: Codable, Sendable { let shares: [ShareView] }

/*
 * A share made, and whether checking whom it is sealed to moved whom this phone trusts (a legacy pin made first-seen, a
 * succession followed, a first guard entry), so what is drawn is judged again.
 */
public struct SharedWith: Sendable {
    public let share: ShareView
    public let trustChanged: Bool
}

/*
 * Someone a share is about to go to, checked: their served keys are the ones the pin holds and
 * agree with this phone's guard. Checked before anything else is done for the share (a photo
 * cleaned or replaced first included), so a changed account stops it before anything changes.
 */
/*
 * A share or link the server made whose note in the owner's sharing ledger then failed: it opens now, but a later rotation
 * won't seal it again, so it closes then. Carries what was made, which a caller treats as granted (a cleaned copy shared
 * this way is never deleted again).
 */
public struct GrantUnrecorded<Granted: Sendable>: LocalizedError, GrantMade, Sendable {
    public let granted: Granted
    public let reason: String
    public var errorDescription: String? {
        "Shared, but HushOS couldn’t note it. Share it again or it may stop opening."
    }
}

/* Thrown though the share or link was made: what it went to is never deleted over one. */
public protocol GrantMade: Error {}

/*
 * A share or link held to a version whose request went out and got no definite answer (no network, a timeout, the server
 * failing, an answer that doesn't read): it may have been made. `reason`: what it failed with.
 */
public struct GrantUnknown: WordedError {
    public let reason: any Error
    public var errorDescription: String? { ErrorWords.say(reason) }
}

public struct CheckedGrantee: Sendable {
    let contact: Contact
    let keys: SealTo
    public let trustChanged: Bool
}
struct ShareCreated: Codable, Sendable {
    let share: ShareView
    /* The item's change number since: the share moved it (`OwnGrants`). A server from before says none. */
    let changeSeq: Int?
}

/*
 * The change numbers this account's own shares and links took an item through here: `to` is the item as it was at `from`,
 * shared. A sheet keeps the row it was opened on, so its next share or link names `to`. Anything else that changes the item
 * gives it a number outside these.
 */
struct OwnGrants {
    private var moved: [NodeRef: (from: Int, to: Int)] = [:]

    func seq(of node: NodeView) -> Int? {
        guard let seq = node.changeSeq, let own = moved[node.ref], own.from <= seq, seq < own.to else { return node.changeSeq }
        return own.to
    }

    mutating func note(_ node: NodeView, named: Int?, to: Int?) {
        guard let named, let to else { return }
        moved[node.ref] = (from: moved[node.ref].flatMap { $0.to == named ? $0.from : nil } ?? named, to: to)
    }
}

/* Where this phone stands with someone looked up by email: for Check it's Maya and the changed-account notice. */
public struct Lookup: Sendable {
    public let contact: Contact
    /* The pin held for this person, after any succession it followed just now. */
    public var pinned: ContactPin?
    /* The served keys are not the ones this phone holds and no signed chain explains it: the notice, never a silent update. */
    public var changed: Bool
    /* The pin is verified and agrees with this phone: "Verified", and Check again. */
    public var verified = false
    /* For a change: whether this phone had them checked, so the notice leads with a check. */
    public var wasVerified = false
    /* For a change: the key commitment of the keys this phone held, for Technical details. */
    public var heldFingerprint: String?
    /* The pin followed their signed succession to the keys looked up just now. */
    public var followed = false
    /*
     * The lookup itself saved or remembered something (followed a succession, settled an act left
     * pending, a first guard entry): whom signatures count for moved, so what is drawn is judged again.
     */
    public var trustChanged = false
    /* Words can be compared, and a pin made, only over an upgraded identity whose keys statement holds. */
    public var upgraded: Bool { contact.upgraded }

    public init(contact: Contact, pinned: ContactPin?, changed: Bool) {
        self.contact = contact
        self.pinned = pinned
        self.changed = changed
    }
}

public enum ContactError: Error, LocalizedError, Equatable {
    case unpinned, changed, message(String)
    /* Their identity is not version 2 yet, or its keys statement does not hold: nothing to pin or seal to. */
    case notUpgraded(String)
    /* Another device (or process) moved this person's pin between the read an act was decided over and its save. */
    case moved
    /* Their keys moved on by a succession nobody followed here yet: sharing with them again (the person's act) follows it. */
    case notFollowed(String)
    public var errorDescription: String? {
        switch self {
        case .unpinned: return "Add them to Contacts first."
        case .changed: return "That address now belongs to a different account."
        case .notUpgraded(let name):
            let first = name.split(separator: " ").first.map(String.init) ?? name
            return "\(first) needs to sign in to HushOS once more first."
        case .moved: return GuardWords.moved
        case .message(let text), .notFollowed(let text): return text
        }
    }
}

/*
 * Whether a served identity is version 2 or 3 and its keys statement holds (the core checks the version, and both
 * halves of the hybrid signature over all four keys, the account and the key version).
 */
func keysHold(userId: String, _ served: ServedContactKeys, identityVersion: Int?, keysSignature: String?) -> Bool {
    guard let version = served.keyVersion, let mlDsa = served.mlDsaPublicKey, let kem = served.kemPublicKey,
          let keysSignature else { return false }
    return servedIdentityVerify(userId: userId, identity: PublicIdentity(
        keyVersion: version, encryptionPublicKey: served.encryptionPublicKey, signingPublicKey: served.signingPublicKey,
        mlDsaPublicKey: mlDsa, kemPublicKey: kem, keysSignature: keysSignature
    ), identityVersion: identityVersion.map(Int64.init))
}

extension Auth {
    static func lookupContact(email: String, as owner: SharedKeychain.Session? = nil) async throws -> Contact {
        // In the body, not the query: an address in a URL ends up in logs along the way.
        let reply = try await call("/api/auth/contacts/lookup", method: "POST", body: ["email": email], as: owner)
        guard let json = reply["contact"] as? [String: Any], let userId = json["userId"] as? String,
              let encryption = json["encryptionPublicKey"] as? String, let signing = json["signingPublicKey"] as? String
        else { throw ContactError.message("No HushOS account uses that email.") }
        let keyVersion = (json["keyVersion"] as? NSNumber)?.uint64Value
        let identityVersion = (json["identityVersion"] as? NSNumber)?.intValue ?? 1
        let mlDsa = json["mlDsaPublicKey"] as? String
        let kem = json["kemPublicKey"] as? String
        let keysSignature = json["keysSignature"] as? String
        let served = ServedContactKeys(keyVersion: keyVersion, encryptionPublicKey: encryption, signingPublicKey: signing,
                                       mlDsaPublicKey: mlDsa, kemPublicKey: kem)
        let upgraded = keysHold(userId: userId, served, identityVersion: identityVersion, keysSignature: keysSignature)
        var fingerprint: String?
        if upgraded, let mlDsa, let kem {
            fingerprint = try identityFingerprintOfKeys(
                encryptionPublicKey: try base64urlDecode(value: encryption), signingPublicKey: try base64urlDecode(value: signing),
                mlDsaPublicKey: try base64urlDecode(value: mlDsa), kemPublicKey: try base64urlDecode(value: kem)
            )
        }
        return Contact(
            userId: userId, name: json["name"] as? String ?? "", email: json["email"] as? String ?? email, keyVersion: keyVersion,
            identityVersion: identityVersion, encryptionPublicKey: encryption, signingPublicKey: signing, mlDsaPublicKey: mlDsa,
            kemPublicKey: kem, keysSignature: keysSignature, upgrade: ServedUpgrade(json: json["upgrade"]), upgraded: upgraded,
            fingerprint: fingerprint
        )
    }

    /*
     * The settings envelope (nil for no row, and for a version 1 row, which no longer opens),
     * the settings key beside it, and the stored sequence: always the row's, version 1 or 2,
     * 0 when there is none. A save names that sequence and is sealed one above it.
     */
    static func settings(as owner: SharedKeychain.Session? = nil) async throws -> (envelope: SettingsEnvelope?, key: SettingsKeyEnvelope?, version: UInt64) {
        let reply = try await onTheWay("/api/auth/settings", as: owner)
        // An account without any says so. Nothing at all is a page of something in between (a Wi-Fi sign-in), never older settings.
        guard !reply.isEmpty else { throw noAnswer }
        let envelope = (reply["settings"] as? [String: Any]).map { json in
            SettingsEnvelope(
                version: UInt32((json["version"] as? NSNumber)?.intValue ?? 0), settingsVersion: (json["settingsVersion"] as? NSNumber)?.uint64Value ?? 0,
                nonce: json["nonce"] as? String ?? "", ciphertext: json["ciphertext"] as? String ?? ""
            )
        }
        let key = (reply["settingsKey"] as? [String: Any]).map { settingsKeyEnvelope(from: $0) }
        let version = (reply["settingsVersion"] as? NSNumber)?.uint64Value ?? envelope?.settingsVersion ?? 0
        return (envelope, key, version)
    }

    static func settingsKeyEnvelope(from json: [String: Any]) -> SettingsKeyEnvelope {
        SettingsKeyEnvelope(nonce: json["nonce"] as? String ?? "", ciphertext: json["ciphertext"] as? String ?? "")
    }

    static func json(_ key: SettingsKeyEnvelope) -> [String: Any] { ["nonce": key.nonce, "ciphertext": key.ciphertext] }

    /* The settings version the server stored the document as. */
    @discardableResult
    static func putSettings(expectedVersion: UInt64, envelope: SettingsEnvelope, as owner: SharedKeychain.Session? = nil) async throws -> UInt64 {
        let reply = try await onTheWay("/api/auth/settings", method: "PUT", body: [
            "expectedVersion": expectedVersion, "version": envelope.version, "nonce": envelope.nonce, "ciphertext": envelope.ciphertext,
        ], as: owner)
        return (reply["settingsVersion"] as? NSNumber)?.uint64Value ?? envelope.settingsVersion
    }

    /* Stored once; 409 (`AuthError.conflict`) when another device stored one first. */
    static func putSettingsKey(_ key: SettingsKeyEnvelope, as owner: SharedKeychain.Session? = nil) async throws {
        _ = try await onTheWay("/api/auth/settings-key", method: "PUT", body: json(key), as: owner)
    }
}

extension DriveAPI {
    public func shares(of nodeId: String, workspaceId: String) async throws -> [ShareView] {
        try await performPublic(try requestPublic("/nodes/\(nodeId)/shares", query: [URLQueryItem(name: "workspaceId", value: workspaceId)]), as: SharesListResponse.self).shares
    }

    /*
     * With `versionId` (a cleaned photo's), the share is for that version alone, on a route of its own: refused unless it
     * is the file's current and only readable version, and answered 404 by a server from before, which grants nothing.
     * Never sent on the plain route, whose body that server would take without the version.
     */
    func createShare(nodeId: String, versionId: String? = nil, changeSeq: Int? = nil, body: sending [String: Any], kept: Dispatch) async throws -> ShareCreated {
        var body = body
        body["changeSeq"] = changeSeq
        let path = versionId.map { "/nodes/\(nodeId)/versions/\($0)/shares" } ?? "/nodes/\(nodeId)/shares"
        return try await performPublic(try mutationPublic(path, body: body), as: ShareCreated.self, kept: kept)
    }

    public func revokeShare(_ shareId: String, workspaceId: String) async throws {
        try await endGrant("/shares/\(shareId)", workspaceId: workspaceId)
    }
}

extension Vault {
    /* Everyone pinned, newest first. */
    public func contacts() async throws -> [ContactPin] {
        try await settingsToLook().contacts.values.sorted { $0.pinnedAt > $1.pinnedAt }
    }

    /*
     * This account's own fingerprint, for the other person to check: version 3, over the four
     * public keys the core re-derived from the private halves it opened, never the served ones.
     */
    public func ownFingerprint() async throws -> String {
        try fingerprint(of: try await identityKeys())
    }

    /*
     * The words for Your twelve words, as of now: the served identity is read first, and when it
     * is not the one this vault opened (the keys were replaced on another device; the one in use
     * is otherwise re-checked only before a signed write, at most every five minutes), that one
     * is forgotten and the served one opened, so the words are those of the identity the server
     * serves at this moment, re-derived from its private halves. It needs the server: offline it
     * fails rather than show words it can't confirm are current, and a 401 is `AuthError.sessionEnded`.
     */
    public func currentOwnFingerprint() async throws -> String {
        try fingerprint(of: try await servedIdentityKeys())
    }

    /*
     * The identity's keys as the server has them now: when the one in use is another (the keys were replaced on another
     * device), it is forgotten and the served one opened, held to this phone's marks as any other.
     */
    func servedIdentityKeys() async throws -> IdentityKeys {
        let served = try await Auth.identity(as: session)
        if let opened = identityEnvelope, !served.servesSameIdentity(as: opened) { forgetIdentity() }
        identityCheckedAt = Date()
        return try await identityKeys()
    }

    private func fingerprint(of keys: IdentityKeys) throws -> String {
        guard let mlDsa = keys.mlDsaPublicKey, let kem = keys.kemPublicKey else { throw AuthError.message("Your keys couldn’t be upgraded. Try again.") }
        return try identityFingerprintOfKeys(
            encryptionPublicKey: try base64urlDecode(value: keys.encryptionPublicKey), signingPublicKey: try base64urlDecode(value: keys.signingPublicKey),
            mlDsaPublicKey: try base64urlDecode(value: mlDsa), kemPublicKey: try base64urlDecode(value: kem)
        )
    }

    public func shares(of item: Opened) async throws -> [ShareView] {
        try await api.shares(of: item.id, workspaceId: item.node.workspaceId)
    }

    /*
     * Shares an item with a contact: the served keys must be the ones the pin (verified or
     * first-seen) holds and agree with this phone's guard (`trustGrantee`), then the node key is
     * sealed to them, signed with both of this identity's signing keys, and the share
     * joins the ledger. A changed account throws `AccountChangedError`: nothing is shared.
     */
    @discardableResult
    public func share(_ item: Opened, with pin: ContactPin, role: String) async throws -> SharedWith {
        // Refused in a family folder before anyone is looked up, unless its setting lets this account share.
        try await share(item, to: try await checkGrantee(pin, for: item), role: role)
    }

    /*
     * Whether this account may share `item` now: in a family folder, as the family's setting allows it. Asked before
     * anything is done for a share or a link (a person looked up, a photo cleaned or its original deleted).
     */
    public func requireMayShare(_ item: Opened) async throws {
        if isFamilyWorkspace(item.node.workspaceId) { return try await requireFamilySharing(item.node.workspaceId) }
        try refuseFamilyWrite(item.node.workspaceId)
    }

    /*
     * The contact's served keys checked against the pin and the guard, for sharing `item`; a changed account throws
     * `AccountChangedError`. Nobody is looked up unless `item` may be shared.
     */
    public func checkGrantee(_ pin: ContactPin, for item: Opened) async throws -> CheckedGrantee {
        try await requireMayShare(item)
        return try await checked(pin.userId, email: pin.email)
    }

    private func checked(_ userId: String, email: String) async throws -> CheckedGrantee {
        let contact = try await Auth.lookupContact(email: email, as: session)
        guard contact.userId.lowercased() == userId.lowercased() else { throw ContactError.changed }
        // Every guard write and settings save forgets the signers (moves this generation): one during the check (a legacy
        // pin made first-seen, a succession followed, a first guard entry) is a change in trust the caller refreshes for.
        let generation = signersGeneration
        let sealing = try await trustGrantee(contact, follow: true)
        return CheckedGrantee(contact: contact, keys: sealing, trustChanged: signersGeneration != generation)
    }

    /*
     * Shares `item` with someone already checked. With `expectedVersionId` (a cleaned photo's), the server grants it only
     * while that is the file's current and only readable version, under the same lock every save takes; a server from
     * before refuses it outright. A share the server made whose note in the ledger then failed throws GrantUnrecorded
     * with the share: it was made. In a family folder the share carries a record its maker signs, as the family's setting
     * allows them, and joins the folder's list of shares, never this account's ledger (docs/family-sharing-design.md 2, 3).
     * Refused as out of date over an item that is as it was shown, it may be the person's keys that moved, by an upgrade just
     * now, or this account's own, by one on another device: both are read again, and it goes again if either did (`asShown`).
     */
    @discardableResult
    public func share(_ item: Opened, to grantee: CheckedGrantee, role: String, expectedVersionId: String? = nil) async throws -> SharedWith {
        var to = grantee
        var own = try await identityKeys().keyVersion
        return try await asShown(item, unexplained: {
            // As the family stands now: nobody is looked up for a share it no longer allows.
            try await requireMayShare(item)
            let now = try await checked(to.contact.userId, email: to.contact.email)
            let mine = try await servedIdentityKeys().keyVersion
            let moved = mine != own || now.keys.kemPublicKey != to.keys.kemPublicKey
            to = CheckedGrantee(contact: now.contact, keys: now.keys, trustChanged: to.trustChanged || now.trustChanged)
            own = mine
            return moved
        }) { item in
            let grantee = to
            if isFamilyWorkspace(item.node.workspaceId) { return try await shareInFamily(item, to: grantee, role: role, expectedVersionId: expectedVersionId) }
            // The own drive's key, taken in the write's turn: never from rows half opened, or from this device's copy alone.
            return try await inWriteTurn { try await shareOwn(item, to: grantee, role: role, expectedVersionId: expectedVersionId) }
        }
    }

    /*
     * A share as a sheet makes it: one made whose note in the ledger failed comes back too, with what to say of it. `trustChanged`
     * is the share's own answer, never the check's before it: a look at the person's keys on the way may have moved trust.
     */
    public func shareSaying(_ item: Opened, to grantee: CheckedGrantee, role: String, expectedVersionId: String? = nil) async throws
        -> (trustChanged: Bool, unrecorded: String?) {
        do {
            return (try await share(item, to: grantee, role: role, expectedVersionId: expectedVersionId).trustChanged, nil)
        } catch let made as GrantUnrecorded<SharedWith> {
            return (made.granted.trustChanged, made.errorDescription)
        }
    }

    /*
     * A new role for somebody: the share made again with it. Made is made, also where its note failed or it isn't on the
     * family's list; `left` says that then.
     */
    public func changeRole(of grantee: CheckedGrantee, on item: Opened, to role: String) async throws -> (trustChanged: Bool, left: String?) {
        do {
            let made = try await shareSaying(item, to: grantee, role: role)
            return (made.trustChanged, made.unrecorded)
        } catch let unlisted as FamilySharesUnlisted {
            return (unlisted.trustChanged, unlisted.errorDescription)
        }
    }

    /*
     * A share or a link of `item` as it was shown. The server refuses one that names a row it has moved past (`changeSeq`).
     * The item is then listed again, and sent again only while it opens from that listing, never from the row held before (it
     * may have left the folder since), with its name and contents still the ones shown: someone else sharing it, or a key
     * change, moves the number too. A refusal that listing it again doesn't explain is the answer, unless `unexplained` (never
     * asked about an item that isn't as it was shown) finds what else to send, which counts as one of the three. It is the
     * answer too where what is asked after it gets none: nothing was made, whatever became of the question.
     */
    func asShown<T>(_ item: Opened, unexplained: () async throws -> Bool = { false }, _ send: (Opened) async throws -> T) async throws -> T {
        var now = item
        var again = 3
        while true {
            do { return try await send(now) } catch let refused as DriveAPIError {
                guard case .stale = refused, again > 0 else { throw refused }
                again -= 1
                guard let found = try await answering(refused, { try await listedNow(item) }), found.name == item.name, found.node.currentVersion?.id == item.node.currentVersion?.id
                else { throw refused }
                if found.node.changeSeq == now.node.changeSeq, found.node.keyEpoch == now.node.keyEpoch {
                    guard try await answering(refused, unexplained) else { throw refused }
                }
                now = found
            }
        }
    }

    private func answering<T>(_ refused: DriveAPIError, _ ask: () async throws -> T) async throws -> T {
        do { return try await ask() } catch where Self.endMayHaveLanded(error) { throw refused }
    }

    /* A share and a link sent naming the item's change number, as shown or as this account's own last one left it. */
    func sendShare(of item: Opened, versionId: String?, body: sending [String: Any], kept: DriveAPI.Dispatch) async throws -> ShareView {
        let seq = ownGrants.seq(of: item.node)
        let made = try await api.createShare(nodeId: item.id, versionId: versionId, changeSeq: seq, body: body, kept: kept)
        ownGrants.note(item.node, named: seq, to: made.changeSeq)
        return made.share
    }

    func sendLink(of item: Opened, versionId: String?, body: sending [String: Any], kept: DriveAPI.Dispatch) async throws -> LinkView {
        let seq = ownGrants.seq(of: item.node)
        let made = try await api.createLink(nodeId: item.id, versionId: versionId, changeSeq: seq, body: body, kept: kept)
        ownGrants.note(item.node, named: seq, to: made.changeSeq)
        return made.link
    }

    private func shareOwn(_ item: Opened, to grantee: CheckedGrantee, role: String, expectedVersionId: String? = nil) async throws -> SharedWith {
        try refuseFamilyWrite(item.node.workspaceId)
        guard let nodeKey = nodeKey(of: item) else { throw notOpened() }
        let contact = grantee.contact
        let keys = try await identityKeys()
        let ctx = ShareContext(workspaceId: item.node.workspaceId, nodeId: item.id, keyEpoch: item.node.keyEpoch, granteeUserId: contact.userId, granterUserId: session.userId)
        let envelope = try shareSealTo(ctx: ctx, nodeKey: nodeKey, granter: keys, grantee: grantee.keys)
        let body: [String: Any] = [
            "workspaceId": item.node.workspaceId, "granteeUserId": contact.userId, "role": role, "keyEpoch": item.node.keyEpoch,
            "shareEnvelope": base64urlEncode(bytes: envelope),
        ]
        // The last moment a stop can still mean nothing was granted; once sent, what the server did is what comes back.
        try Task.checkCancellation()
        let kept = DriveAPI.Dispatch()
        let share: ShareView
        do {
            share = try await sendShare(of: item, versionId: expectedVersionId, body: body, kept: kept)
        } catch {
            throw Self.unmade(error, kept, heldTo: expectedVersionId)
        }
        let made = SharedWith(share: share, trustChanged: grantee.trustChanged)
        do {
            try await noteGrant { $0.addShare(node: item.id, grantee: contact.userId) }
        } catch {
            throw GrantUnrecorded(granted: made, reason: error.localizedDescription)
        }
        return made
    }

    /*
     * A share from a family folder: sealed under the node's key as the ledger holds it, with the record the core
     * signs for the grantee's checked keys (refused unless the family's setting allows this account), then its
     * digest added to the folder's list. A list that can't be written is said (`FamilySharesUnlisted`): the share
     * stands, and the next key change ends it.
     */
    private func shareInFamily(_ item: Opened, to grantee: CheckedGrantee, role: String, expectedVersionId: String?) async throws -> SharedWith {
        let workspaceId = item.node.workspaceId
        // Again, where the share is made: the setting may have changed while a photo was cleaned.
        try await requireFamilySharing(workspaceId)
        let contact = grantee.contact
        let keys = try await identityKeys()
        let (share, record) = try await writing { () async throws -> (ShareView, SignedShareRecord) in
            guard try await familyTarget(workspaceId) else { throw FamilyWriteError.notOpen }
            let nodeKey = try await writableKey(of: item)
            let record = try areaLedger.familyShareRecord(
                workspaceId: workspaceId, nodeId: item.id,
                grantee: .user(userId: contact.userId.lowercased(), encryptionPublicKey: grantee.keys.encryptionPublicKey, kemPublicKey: grantee.keys.kemPublicKey),
                role: role == "editor" ? .editor : .viewer, granter: try await listedKeys(workspaceId)
            )
            let ctx = ShareContext(workspaceId: workspaceId, nodeId: item.id, keyEpoch: item.node.keyEpoch, granteeUserId: contact.userId, granterUserId: session.userId)
            let envelope = try shareSealTo(ctx: ctx, nodeKey: nodeKey, granter: keys, grantee: grantee.keys)
            try await sendingIntoFamily(workspaceId)
            // The last moment a stop can still mean nothing was granted, as in My files.
            try Task.checkCancellation()
            let body: [String: Any] = [
                "workspaceId": workspaceId, "granteeUserId": contact.userId, "role": role, "keyEpoch": item.node.keyEpoch,
                "shareEnvelope": base64urlEncode(bytes: envelope), "record": Self.wire(record),
            ]
            let kept = DriveAPI.Dispatch()
            let share: ShareView
            do {
                share = try await sendShare(of: item, versionId: expectedVersionId, body: body, kept: kept)
            } catch {
                // It may have been made all the same, in place of one the list still holds.
                if kept.went, Self.endMayHaveLanded(error) {
                    _ = await FamilySharesList.owing(FamilyOwed(looks: [FamilyLook(grant: FamilyGrant(nodeId: item.id, grantee: contact.userId))]), in: workspaceId, on: self)
                }
                throw Self.unmade(error, kept, heldTo: expectedVersionId)
            }
            return (share, record)
        }
        // A role change replaces the pair's entry on the list in the same edit (FamilySharesList.list).
        do {
            try await listMade(record, in: workspaceId, nodeId: item.id, grantee: contact.userId)
        } catch var unlisted as FamilySharesUnlisted {
            unlisted.trustChanged = grantee.trustChanged
            throw unlisted
        }
        return SharedWith(share: share, trustChanged: grantee.trustChanged)
    }

    /* `work` to its end, whatever becomes of the task that asks: closing the share sheet cancels its own. */
    func toItsEnd<T: Sendable>(_ work: sending @escaping () async throws -> T) async throws -> T { try await Task { try await work() }.value }

    /*
     * Why a share or link's request failed. A closed sheet stops it up to the moment it goes out, and its outcome is kept
     * from then on (DriveAPI.Dispatch). One held to a version that went out and got no definite answer is GrantUnknown: it
     * may have been made, so what it went to isn't deleted over it. One that never went made nothing.
     */
    static func unmade(_ error: any Error, _ kept: DriveAPI.Dispatch, heldTo versionId: String?) -> any Error {
        versionId != nil && kept.went && endMayHaveLanded(error) ? GrantUnknown(reason: error) : error
    }

    /* A share or link just made noted in this account's own ledger. */
    func noteGrant(_ change: @escaping @Sendable (inout SharingLedger) -> Void) async throws {
        try await Task { _ = try await updateSettings { change(&$0.ledger) } }.value
    }

    /* A share or link just made put on its folder's list: a list write stopped halfway would leave what was shared off it. */
    func listMade(_ record: SignedShareRecord, in workspaceId: String, nodeId: String, grantee: String) async throws {
        try await toItsEnd { try await self.listFamilyShare(record, in: workspaceId, nodeId: nodeId, grantee: grantee) }
    }

    /* Out of the ledger first, so the rotation that follows never seals to them again. In a family folder: ended, then off its list. */
    public func revokeShare(_ share: ShareView, for item: Opened) async throws {
        if isFamilyWorkspace(item.node.workspaceId) {
            try await endFamilyShare(FamilyShareRow(id: share.id, workspaceId: item.node.workspaceId, nodeId: item.id, role: share.role,
                                                    createdAt: share.createdAt, sharedBy: nil,
                                                    grantee: FamilyShareRow.Person(id: share.grantee.id, name: share.grantee.name, email: share.grantee.email),
                                                    recordDigest: share.recordDigest, record: share.record))
            return
        }
        // In a write's turn: the drive catches up first, rather than this being refused with the ledger already changed.
        try await inWriteTurn {
            var held = false
            try await updateSettings {
                held = $0.ledger.holdsShare(node: item.id, grantee: share.grantee.id)
                $0.ledger.removeShare(node: item.id, grantee: share.grantee.id)
            }
            let owed = rotationsOwed.add(item.id, in: item.node.workspaceId)
            do {
                // Nil: over already, stopped by another device, as a server from before `ended` says it. That one may have left the
                // keys as they were, so the change is owed all the same.
                _ = try await unlessGone(in: item.node.workspaceId) { [api] in try await api.revokeShare(share.id, workspaceId: item.node.workspaceId) }
            } catch {
                // Refused, so nothing ended (made again since, 409 `conflict`): back in, or the live share would end at the next key change.
                if !Self.endMayHaveLanded(error) {
                    rotationsOwed.remove([owed])
                    if held { _ = try? await updateSettings { $0.ledger.addShare(node: item.id, grantee: share.grantee.id) } }
                }
                guard Self.endMayHaveLanded(error) else { throw error }
                throw StopUnanswered(stopped: .person(share.grantee.name.isEmpty ? share.grantee.email : share.grantee.name), item: item.id, name: item.name)
            }
        }
    }
}

/* One row of "shared by me": a share or a link, and the item it points at once its name is opened. */
public struct SharedByMe: Sendable, Identifiable {
    public let id: String
    public let item: Opened?
    public let node: NodeView
    public let share: ShareView?
    public let link: LinkView?
}

struct SharedByMeResponse: Codable, Sendable {
    struct Share: Codable, Sendable {
        let id: String
        let role: String
        let keyEpoch: UInt64
        let createdAt: String
        let suite: Int?
        let grantee: ShareView.Grantee
        let node: NodeView
        /* The grantee's identity as served now: what a re-seal is checked against the pin with. */
        var granteeIdentity: ServedIdentity? = nil
        /* Of a suite that opens for nobody any more (1 to 3): sealed again on sight. */
        var retired: Bool { suite.map { $0 < 4 } ?? true }
    }
    struct Link: Codable, Sendable {
        let id: String
        let keyEpoch: UInt64
        let secretEnvelope: String?
        let hasPassword: Bool
        let expiresAt: String?
        let useCount: Int
        let lastUsedAt: String?
        let createdAt: String
        var kdfVersion: Int? = nil
        let node: NodeView
    }
    let shares: [Share]
    let links: [Link]
}

/* GET /shares/given: what `GET /shares/mine` lists, with its people beside the rows. */
struct SharesGiven: Decodable, Sendable {
    struct Row: Decodable, Sendable {
        let id: String
        let role: String
        let keyEpoch: UInt64
        let createdAt: String
        let suite: Int?
        let granteeId: String
        let node: NodeView
    }
    let shares: [Row]
    let links: [SharedByMeResponse.Link]
    let people: [SharedWithMeView.Granter]

    func response() throws -> SharedByMeResponse {
        let people = SharePeople(people)
        return SharedByMeResponse(shares: try shares.map { row in
            let person = try people[row.granteeId]
            return .init(id: row.id, role: row.role, keyEpoch: row.keyEpoch, createdAt: row.createdAt, suite: row.suite,
                         grantee: .init(id: person.id, name: person.name, email: person.email), node: row.node,
                         granteeIdentity: ServedIdentity(keyVersion: person.keyVersion, identityVersion: person.identityVersion,
                                                         encryptionPublicKey: person.encryptionPublicKey, signingPublicKey: person.signingPublicKey ?? "",
                                                         mlDsaPublicKey: person.mlDsaPublicKey, kemPublicKey: person.kemPublicKey,
                                                         keysSignature: person.keysSignature, upgrade: person.upgrade))
        }, links: links)
    }
}

extension DriveAPI {
    func sharedByMe() async throws -> SharedByMeResponse {
        do {
            return try await performPublic(try requestPublic("/shares/given"), as: SharesGiven.self, certain: true).response()
        } catch DriveAPIError.server(501, _) {
            // Its own `unsupported`: a server from before that list, where nobody has upgraded their keys.
            return try await performPublic(try requestPublic("/shares/mine"), as: SharedByMeResponse.self)
        }
    }
}

extension Vault {
    /* Opens a node of this workspace by listing the folder it sits in, which opens the whole chain above. */
    func openAnywhere(_ node: NodeView) async -> Opened? {
        if let done = opened[node.ref] { return done }
        if let parent = node.parentId {
            // In the node's own workspace: a share's folder this vault hasn't opened is never looked for in the own drive.
            _ = try? await listChildren(of: parent, in: node.workspaceId)
        } else if let root = try? await rootId() {
            _ = try? await listChildren(of: root)
        }
        return opened[node.ref] ?? (try? open(node))
    }

    /* Everything this account shared out: to people, and by link. */
    public func sharedByMe() async throws -> [SharedByMe] {
        let reply = try await api.sharedByMe()
        var rows: [SharedByMe] = []
        for share in reply.shares {
            let item = await openAnywhere(share.node)
            let view = ShareView(id: share.id, role: share.role, keyEpoch: share.keyEpoch, createdAt: share.createdAt, suite: share.suite, grantee: share.grantee)
            rows.append(SharedByMe(id: "share-" + share.id, item: item, node: share.node, share: view, link: nil))
        }
        for link in reply.links {
            let item = await openAnywhere(link.node)
            let view = LinkView(id: link.id, keyEpoch: link.keyEpoch, secretEnvelope: link.secretEnvelope, hasPassword: link.hasPassword, expiresAt: link.expiresAt, useCount: link.useCount, lastUsedAt: link.lastUsedAt, createdAt: link.createdAt, kdfVersion: link.kdfVersion)
            rows.append(SharedByMe(id: "link-" + link.id, item: item, node: link.node, share: nil, link: view))
        }
        return rows
    }
}

/* Who can open each of one's own shared items: the people on it and how many links open it. Names are the server's; nothing is opened. */
public struct SharingIndex: Sendable {
    public struct Entry: Sendable, Equatable {
        public var people: [ShareView.Grantee] = []
        /* Grantee id to role ("viewer" or "editor"). */
        public var roles: [String: String] = [:]
        public var links = 0
    }
    public var entries: [String: Entry] = [:]
    /* What By me lists (`SharingRefresh.listing`). */
    public var listed: Set<String> = []
}

extension Vault {
    /*
     * GET /shares/given. The sharing listing always asks afresh (it is asked again right after a change and must show it), and By me (`sharedByMe`) does too;
     * the upgrade pass `join`s a request already on its way instead of sending its own.
     */
    func sharedByMeAnswer(join: Bool = false) async throws -> SharedByMeResponse {
        if join, let sharedByMeRequest { return try await sharedByMeRequest.value }
        let task = Task { [api] in try await api.sharedByMe() }
        sharedByMeRequest = task
        defer { if sharedByMeRequest == task { sharedByMeRequest = nil } }
        return try await task.value
    }

    /* The same answer as `sharedByMe`, keyed by node, without opening any node: cheap enough to ask on every refresh. */
    public func sharingIndex() async throws -> SharingIndex {
        let reply = try await sharedByMeAnswer()
        var index = SharingIndex()
        for share in reply.shares {
            index.entries[share.node.id, default: .init()].people.append(share.grantee)
            index.entries[share.node.id, default: .init()].roles[share.grantee.id] = share.role
        }
        for link in reply.links { index.entries[link.node.id, default: .init()].links += 1 }
        index.listed = SharingRefresh.listing(shares: reply.shares.map { ($0.id, $0.role) }, links: reply.links.map { SharingRefresh.link($0.id, hasPassword: $0.hasPassword, expiresAt: $0.expiresAt) })
        return index
    }
}

/*
 * "Find someone" on People, by the web's rule: offered from eight people (a shorter list
 * fits on a screen and is found by eye), kept while anything is typed so a list that shrank
 * below eight never hides the field holding the text, and matching a name or an email,
 * trimmed and case-insensitive. Both sides are NFC first, so a name stored decomposed matches
 * what a keyboard types; accents still count ("e" doesn't find "é"), as on the web.
 */
public enum PeopleFilter {
    public static let from = 8

    public static func offered(count: Int, query: String) -> Bool { count >= from || !query.isEmpty }

    /* The query as typed, trimmed: what People quotes back. */
    public static func typed(_ query: String) -> String { query.trimmingCharacters(in: .whitespacesAndNewlines) }

    /* The query as matched: blank means everyone. */
    public static func needle(_ query: String) -> String { folded(typed(query)) }

    public static func matches(name: String, email: String, query: String) -> Bool {
        let needle = needle(query)
        return needle.isEmpty || folded(name).contains(needle) || folded(email).contains(needle)
    }

    /*
     * What the filter found, in the web's words: shown in the list when nobody matches, and said
     * to VoiceOver either way. Nil while nothing (or only spaces) is typed.
     */
    public static func result(shown: Int, of total: Int, query: String) -> String? {
        let typed = typed(query)
        guard !typed.isEmpty else { return nil }
        return shown == 0 ? "Nobody here matches “\(typed)”." : "\(shown) of \(total) shown"
    }

    private static func folded(_ text: String) -> String { text.precomposedStringWithCanonicalMapping.lowercased() }

    public static func shown(_ pins: [ContactPin], query: String) -> [ContactPin] {
        pins.filter { matches(name: $0.name, email: $0.email, query: query) }
    }
}
