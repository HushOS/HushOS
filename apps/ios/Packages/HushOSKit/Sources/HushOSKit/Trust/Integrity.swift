import Foundation
import HushOSCore

/*
 * Who wrote an item, as far as this person can tell (docs/integrity-design.md,
 * "Writer signatures" and "Round 3"). Every node's metadata and every version carries
 * the writer's Ed25519 signature; the server names the writer by id alone, and only
 * keys this person trusts for that account count: their own and a verified pin's,
 * each with its current key (which alone verifies) and the keys it replaced (which
 * only ever say "retired"). Anything else is Unverified: a warning, never a lock.
 */

/* Who a verdict names, from this person's own pins only: the server sends an id and nothing else. */
public enum Writer: Sendable, Equatable, Hashable {
    case you
    /* A contact whose words this person checked, by the name on the pin as a line shows it (the core's shown_name). */
    case contact(String)
    /* Anyone else, or nobody named. */
    case unchecked

    /* The writer mid-sentence: "you", "Maya", "someone you haven’t checked". */
    public var phrase: String {
        switch self {
        case .you: "you"
        case .contact(let name): name
        case .unchecked: "someone you haven’t checked"
        }
    }
}

public enum Provenance: Sendable, Equatable, Hashable {
    /* Signed in the name of someone trusted, and the signature doesn't hold. */
    case badSignature(Writer)
    /* It holds only under a signing key its writer has since replaced. */
    case retiredKey(Writer)
    /* Signed by nobody this person has checked; the id is the account the server names, for a check where one makes sense. */
    case unknownSigner(signerId: String?)
    /* Re-locked by someone trusted, who vouches for nothing more than that. */
    case resealed(Writer)
    /* No signature: written before signatures, or stripped. Said exactly like any other unconfirmed record. */
    case unsigned
    /* The check could not run: whom this person trusts didn't load, or the check failed. Never shown as clean. */
    case unchecked
    /* In a family folder: signed with keys other than the ones this person checked for the writer, and no signed chain joins them. */
    case keyConflict(Writer)
    /* In a family folder: written by someone who has since left the family (`family`, its name), never vouched for by it. */
    case formerMember(Writer, family: String)
    /* In a family folder: the family's mark, worded as the web words it (FamilyLines). */
    case family(FamilyMark)

    /* Worst first, for a node whose metadata and current version say different things. */
    var rank: Int {
        switch self {
        case .badSignature: 7
        case .keyConflict: 6
        case .retiredKey: 5
        case .unknownSigner, .formerMember: 4
        case .family(let mark): mark.danger ? 6 : 4
        case .resealed: 3
        case .unsigned: 2
        case .unchecked: 1
        }
    }

    /* The words for the explanation, as every client says them. */
    public var explanation: String {
        switch self {
        // docs/optional-verification.md 6.12: calm, and only for what can't be confirmed.
        case .badSignature(.you):
            "HushOS couldn’t confirm this was written by you."
        case .badSignature(.contact(let name)):
            "HushOS couldn’t confirm this was written by \(name.split(separator: " ").first.map(String.init) ?? name)."
        case .badSignature(.unchecked):
            "HushOS couldn’t confirm who wrote this."
        case .retiredKey(.you):
            "Signed with keys you have since replaced."
        case .retiredKey(let writer):
            "Signed with keys \(writer.phrase) has since replaced."
        case .unknownSigner:
            "HushOS can’t tell who wrote this."
        case .resealed(let writer):
            "Re-locked by \(writer.phrase); HushOS couldn’t confirm who wrote it before."
        case .unsigned:
            "HushOS can’t tell who wrote this."
        case .unchecked:
            Self.couldNotCheck
        case .keyConflict(.contact(let name)):
            "\(name.split(separator: " ").first.map(String.init) ?? name)’s account looks different here than in your contacts."
        case .keyConflict:
            "Its writer’s account looks different here than in your contacts."
        case .formerMember(let writer, let family):
            "Written by \(writer.phrase), who has left \(family)."
        case .family(let mark):
            mark.lines.joined(separator: " ")
        }
    }

    public static let couldNotCheck = "HushOS couldn’t check this right now."

    /* The more serious of two verdicts; nil (verified) yields to anything. */
    static func worst(_ a: Provenance?, _ b: Provenance?) -> Provenance? {
        switch (a, b) {
        case (nil, let other), (let other, nil): other
        case (let a?, let b?): b.rank > a.rank ? b : a
        }
    }
}

/*
 * A copy saved from a link by this person or a checked contact ("Saved copies, by where they
 * came from"): no mark on the row, since it was kept on purpose, and a neutral line in Info
 * and the viewer saying where it came from. Only a current trusted key yields it.
 */
public struct SavedCopy: Sendable, Equatable, Hashable {
    public let writer: Writer

    /* The line Info and the viewer show, as every client says it. */
    public var line: String { "\(saved) \(Self.unconfirmed)" }
    /* Its two sentences: the first gives way where there is little room, never the second. */
    public var saved: String { "Saved from a link by \(writer.phrase)." }
    public static let unconfirmed = "HushOS can’t confirm who made the original."
}

/*
 * Who added an item, first seen and nobody checked them: the way to check them goes by their address, or their family.
 * Their name is their own words: one line of at most 64 characters, without what is invisible or turns what follows it.
 * Their address is cleaned the same and shown whole: it tells two people of one name apart.
 */
public struct SeenWriter: Sendable, Equatable {
    public let name: String
    public let id: String
    public let email: String?
    /* The family whose verdict named them (a family taken on first use): its member check, for a member. */
    public let groupId: String?

    public init(name: String, id: String, email: String?, groupId: String?) {
        self.name = shownName(name: name) ?? ""
        self.id = id
        self.email = email?.isEmpty == false ? email : nil
        self.groupId = groupId
    }

    /*
     * How they are named where they are shown: a family's member by the name the server serves with their address beside it
     * (D10), since nothing on this phone vouches for the name; anyone else by the name this person's own contacts give.
     */
    public var shown: String {
        let address = email.flatMap { shownAddress(address: $0) }
        if name.isEmpty { return address ?? "Someone" }
        guard groupId != nil, let address, address.lowercased() != name.lowercased() else { return name }
        return "\(name) (\(address))"
    }

    public static let notVerified = "Not verified"
}

/* A trust set that can't be read in full is refused whole: checking against part of it would pass records off as clean. */
public enum SignersError: Error, LocalizedError, Equatable {
    case unreadableKey
    public var errorDescription: String? { "HushOS couldn’t read the keys of someone you trust, so nothing was checked." }
}

/*
 * The signing keys this person trusts, by account: what every integrity verdict is made
 * against. Built by the vault; pure from here on, so the decisions are testable.
 */
public struct TrustedSigners: Sendable, Equatable {
    struct Keys: Sendable, Equatable {
        var current: Data
        var retired: [Data]
        /* A first-seen pin's: its records read `seen`, never verified. */
        var seen = false
        /* Those of them that never signed in version 1. */
        var onlyVersion2: [Data] = []
    }

    /* Account id (lowercase) to its current signing key and the ones it replaced. */
    private(set) var keys: [String: Keys] = [:]
    /* Account id (lowercase) to how a verdict names them. */
    private(set) var writers: [String: Writer] = [:]

    public init() {}

    /*
     * This account's own identities (the current one first, then the earlier ones) and every
     * verified pin's signing key, with the earlier ones a succession chain vouched for as
     * retired. A pin that needs its words checked again vouches for nobody. Throws when a key
     * that should count doesn't read.
     */
    public init(userId: String, identities: [IdentityKeys], pins: some Sequence<ContactPin>) throws {
        for pin in pins where pin.userId.lowercased() != userId.lowercased() {
            // Verified pins verify; first-seen ones read `seen` (no mark, "Not verified" in Info); anything else vouches for nobody.
            let trust = pin.trust
            guard trust == .verified || trust == .seen else { continue }
            try self.trust(pin.userId, current: pin.signingPublicKey, retired: pin.previousSigningKeys ?? [], as: .contact(shownName(name: pin.name) ?? shownAddress(address: pin.email) ?? "Someone"), seen: trust == .seen,
                           onlyVersion2: pin.onlyVersion2 ?? [])
        }
        if let current = identities.first {
            try trust(userId, current: current.signingPublicKey, retired: identities.dropFirst().map(\.signingPublicKey), as: .you)
        }
    }

    /* Trusts `current` (base64url, 32 bytes) for `userId`, and `retired` as keys it replaced. */
    public mutating func trust(_ userId: String, current: String, retired: [String] = [], as writer: Writer, seen: Bool = false, onlyVersion2: [String] = []) throws {
        func key(_ value: String) throws -> Data {
            guard let bytes = try? base64urlDecode(value: value), bytes.count == 32 else { throw SignersError.unreadableKey }
            return bytes
        }
        let now = try key(current)
        var earlier: [Data] = []
        for value in retired {
            let bytes = try key(value)
            if bytes != now && !earlier.contains(bytes) { earlier.append(bytes) }
        }
        let id = userId.lowercased()
        keys[id] = Keys(current: now, retired: earlier, seen: seen, onlyVersion2: onlyVersion2Noted(lists: [onlyVersion2]))
        writers[id] = writer
    }

    func trusted(_ signer: Signer?) -> TrustedKeys? {
        guard let signer, let keys = keys[signer.id.lowercased()] else { return nil }
        return TrustedKeys(current: keys.current, retired: keys.retired, seen: keys.seen, onlyVersion2: keys.onlyVersion2)
    }

    /* How a verdict names the account the server says signed: only from this person's own pins. */
    public func writer(_ signer: Signer?) -> Writer {
        guard let signer else { return .unchecked }
        return writers[signer.id.lowercased()] ?? .unchecked
    }

    /* Present but unreadable is a signature that cannot hold, as the web reads it. */
    private static func signature(_ value: String?) -> Data? {
        guard let value else { return nil }
        return (try? base64urlDecode(value: value)) ?? Data()
    }

    /*
     * What a key change signs a record in version 2 as, which it seals again: re-sealed, whoever wrote it. Such a one is judged with
     * its other half alone, which nobody here has asked for, and no record may hold up a key change (the core's key_change_priors).
     * Nil for every other, which goes by its verdict.
     */
    static func unjudgedPrior(_ signature: String?) -> Integrity? { (Self.signature(signature)?.count ?? 0) > 64 ? .resealed : nil }

    public func metadata(of node: NodeView) -> Integrity {
        // An envelope that doesn't decode is signed by nobody: it can only fail against a trusted key.
        let envelope = (try? base64urlDecode(value: node.metadataEnvelope)) ?? Data()
        return metadataIntegrity(
            trusted: trusted(node.metadataSigner),
            statement: MetadataStatement(workspaceId: node.workspaceId, nodeId: node.id, kind: node.isFolder ? .folder : .file, metadataVersion: node.metadataVersion),
            metadataEnvelope: envelope, signature: Self.signature(node.metadataSignature)
        )
    }

    /* A version's verdict, by its own fields: the current one on a node, an earlier one in the list, one a rotation re-seals. */
    public func version(id: String, objectId: String, contentSuite: UInt32, contentKeyEnvelope: String, signer: Signer?, signature: String?, of node: NodeView) -> Integrity {
        let envelope = (try? base64urlDecode(value: contentKeyEnvelope)) ?? Data()
        return versionIntegrity(
            trusted: trusted(signer),
            statement: VersionStatement(workspaceId: node.workspaceId, nodeId: node.id, versionId: id, objectId: objectId, contentSuite: contentSuite),
            contentKeyEnvelope: envelope, signature: Self.signature(signature)
        )
    }

    public func version(_ version: VersionView, of node: NodeView) -> Integrity {
        self.version(id: version.id, objectId: version.objectId, contentSuite: version.contentSuite, contentKeyEnvelope: version.contentKeyEnvelope,
                     signer: version.signer, signature: version.signature, of: node)
    }

    public func version(_ version: VersionListView, of node: NodeView) -> Integrity {
        self.version(id: version.id, objectId: version.objectId, contentSuite: version.contentSuite, contentKeyEnvelope: version.contentKeyEnvelope,
                     signer: version.signer, signature: version.signature, of: node)
    }

    func provenance(_ integrity: Integrity, signer: Signer?) -> Provenance? {
        switch integrity {
        // A first-seen writer's records carry no mark: nothing is wrong, nobody checked (Info says "Not verified").
        case .verified, .seen: nil
        case .unknownSigner: .unknownSigner(signerId: signer?.id)
        case .badSignature: .badSignature(writer(signer))
        case .unsigned: .unsigned
        case .resealed: .resealed(writer(signer))
        case .retiredKey: .retiredKey(writer(signer))
        case .unchecked: .unchecked
        // Kept on purpose from a link: no mark (Info says where it came from; see `savedCopy`).
        case .savedFromLink: nil
        }
    }

    private func saved(_ integrity: Integrity, signer: Signer?) -> SavedCopy? {
        integrity == .savedFromLink ? SavedCopy(writer: writer(signer)) : nil
    }

    /*
     * Where a node came from when it was saved from a link: its metadata or current version
     * holds a saved signature and nothing about it carries a mark. A mark always wins.
     */
    public func savedCopy(of node: NodeView) -> SavedCopy? {
        guard provenance(of: node) == nil else { return nil }
        if let saved = saved(metadata(of: node), signer: node.metadataSigner) { return saved }
        guard !node.isFolder, let current = node.currentVersion else { return nil }
        return saved(version(current, of: node), signer: current.signer)
    }

    /*
     * Who made a file that a tool made from one sent through a link: this person or a contact they checked, by the
     * content's writer. Its records say saved, as those of what it was made from do. Nil where a mark speaks, and for
     * one nobody checked (seenBy).
     */
    public func maker(of node: NodeView) -> String? {
        guard provenance(of: node) == nil, let current = node.currentVersion else { return nil }
        let integrity = version(current, of: node)
        guard integrity == .verified || integrity == .savedFromLink else { return nil }
        return switch writer(current.signer) {
        case .you: "You"
        case .contact(let name): name
        case .unchecked: nil
        }
    }

    /* The same for one version in the versions list or the viewer. `family`: whether it counts is its family's to say, which was asked before this. */
    public func savedCopy(of version: VersionListView, in node: NodeView, family: Bool = false) -> SavedCopy? {
        guard family || counts(version), said(of: version, in: node) == nil else { return nil }
        return saved(self.version(version, of: node), signer: version.signer) ?? saved(metadata(of: node), signer: node.metadataSigner)
    }

    /*
     * The mark a node carries: nil when its metadata (and, for a file, its current version)
     * verify; otherwise the worst of the two, naming the writer of that record.
     */
    public func provenance(of node: NodeView) -> Provenance? {
        let metadata = provenance(metadata(of: node), signer: node.metadataSigner)
        guard !node.isFolder, let current = node.currentVersion else { return metadata }
        return Provenance.worst(metadata, provenance(version(current, of: node), signer: current.signer))
    }

    /*
     * Who added an item whose writer this person's devices first saw and nobody checked (2.6):
     * nil when a mark speaks instead, when every record verified, or when nobody can be named.
     * The content's writer first: who added what is there now.
     */
    public func seenBy(of node: NodeView) -> (name: String, id: String)? {
        guard provenance(of: node) == nil else { return nil }
        var records: [(Integrity, Signer?)] = [(metadata(of: node), node.metadataSigner)]
        if !node.isFolder, let current = node.currentVersion { records.append((version(current, of: node), current.signer)) }
        for (integrity, signer) in records.reversed() where integrity == .seen {
            if let signer, case .contact(let name) = writer(signer) { return (name, signer.id) }
        }
        return nil
    }

    /*
     * An earlier (or the current) version in the versions list: its own signature, beside the node's metadata. One
     * that isn't confirmed, by somebody trusted now as they were then, couldn't be checked, whoever signed it: only a name that is
     * dangerous says more, or its Try again would be gone (Android's `severity`).
     */
    public func provenance(of version: VersionListView, in node: NodeView) -> Provenance? {
        if counts(version) { return said(of: version, in: node) }
        if let name = provenance(metadata(of: node), signer: node.metadataSigner), name.rank > Provenance.retiredKey(writer(node.metadataSigner)).rank { return name }
        return .unchecked
    }

    private func counts(_ version: VersionListView) -> Bool {
        guard let by = version.confirmed else { return false }
        guard let closer = by.closer else { return version.pastKey == nil }
        return by.keys == trusted(Signer(id: closer))?.all
    }

    private func said(of version: VersionListView, in node: NodeView) -> Provenance? {
        Provenance.worst(provenance(metadata(of: node), signer: node.metadataSigner), provenance(self.version(version, of: node), signer: version.signer))
    }
}

/*
 * Whom this person trusts, as far as the app got: still loading, loaded, or failed. A
 * failure (the identity history, the settings with the pins, or settings refused as
 * rolled back) marks every record "Couldn't check": never clean because a request failed.
 */
public enum TrustState: Sendable, Equatable {
    case pending
    case loaded(TrustedSigners)
    case failed(String)

    /* Runs the load; anything it throws is a failure the marks show, not an absence of marks. */
    public static func load(_ body: @Sendable () async throws -> TrustedSigners) async -> TrustState {
        do { return .loaded(try await body()) } catch {
            return .failed(ErrorWords.say(error) ?? ErrorWords.generic)
        }
    }

    public var signers: TrustedSigners? {
        if case .loaded(let signers) = self { return signers }
        return nil
    }
}

/*
 * Verdicts kept per record, since rows ask on every draw. The stamp covers everything a
 * verdict depends on, the envelopes included: a server swapping an envelope under the same
 * signature and versions must be checked again, not answered from the cache.
 */
public struct VerdictCache: Sendable {
    private var entries: [String: (stamp: String, value: Provenance?)] = [:]

    public init() {}

    static func stamp(of node: NodeView) -> String {
        let current = node.currentVersion
        return [node.kind, String(node.metadataVersion), node.metadataEnvelope, node.metadataSignature ?? "-", node.metadataSigner?.id ?? "-",
                current?.id ?? "-", current?.objectId ?? "-", current.map { String($0.contentSuite) } ?? "-", current?.contentKeyEnvelope ?? "-",
                current?.signature ?? "-", current?.signer?.id ?? "-"].joined(separator: "|")
    }

    /* Nil while whom to trust is still loading; "Couldn't check" for every record once that failed. */
    public mutating func provenance(of node: NodeView, under state: TrustState) -> Provenance? {
        switch state {
        case .pending: return nil
        case .failed: return .unchecked
        case .loaded(let signers):
            let key = node.workspaceId.lowercased() + "/" + node.id.lowercased()
            let stamp = Self.stamp(of: node)
            if let cached = entries[key], cached.stamp == stamp { return cached.value }
            let value = signers.provenance(of: node)
            entries[key] = (stamp, value)
            return value
        }
    }

    public mutating func reset() { entries = [:] }
}

extension TrustState {
    /* An earlier version's mark in the list and the viewer; not cached, since a list is drawn once. */
    public func provenance(of version: VersionListView, in node: NodeView) -> Provenance? {
        switch self {
        case .pending: nil
        case .failed: .unchecked
        case .loaded(let signers): signers.provenance(of: version, in: node)
        }
    }

    /* Who added it, first seen and not verified, for Info and the viewer; nil until whom to trust loaded. */
    public func seenBy(of node: NodeView) -> (name: String, id: String)? { signers?.seenBy(of: node) }

    /* Saved from a link, for Info and the viewer; nil until whom to trust loaded, and when it failed (that shows "Couldn't check"). */
    public func savedCopy(of node: NodeView) -> SavedCopy? { signers?.savedCopy(of: node) }

    public func maker(of node: NodeView) -> String? { signers?.maker(of: node) }

    public func savedCopy(of version: VersionListView, in node: NodeView, family: Bool) -> SavedCopy? { signers?.savedCopy(of: version, in: node, family: family) }
}

/*
 * A person in a line about them, by the name the server serves, cleaned (the core's shown_name), or by their address where
 * nothing of the name can be shown; nil where neither can.
 */
public func lineName(_ name: String, email: String?) -> String? { shownName(name: name) ?? email.flatMap { shownAddress(address: $0) } }

/* The same with the address beside the name, where two people may share one. */
public func personLine(_ name: String, email: String?) -> String {
    let address = email.flatMap { shownAddress(address: $0) }
    guard let shown = shownName(name: name) else { return address ?? "Someone" }
    guard let address, address.lowercased() != shown.lowercased() else { return shown }
    return "\(shown) (\(address))"
}
