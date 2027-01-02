import Foundation
import HushOSCore

/*
 * Subtree rotation, as the web does it after a share is revoked: every node
 * below the root gets a fresh key at the target epoch, parents first; its
 * metadata, versions, and the shares and links the owner's ledger holds (shares
 * only to keys a checked pin vouches for) are sealed again under it. Whatever
 * else the server lists is left out, and the server revokes what was not
 * re-sealed. The server hands out the work in depth order and applies each
 * batch; a node whose parent is not ready yet comes back later. A batch never
 * holds a node beside its parent (`deferChildren`): the children go once the
 * parent's key is the server's.
 */
struct RotationView: Codable, Sendable, Equatable {
    let nodeId: String
    let targetEpoch: UInt64
}

/* Whether a key change runs in a drive, as its workspace says: none only when the server says so in as many words. */
struct RunningRotation: Decodable, Sendable {
    let workspaceId: String
    let rotation: RotationView?

    private enum Key: String, CodingKey { case workspaceId, rotation }

    init(from decoder: any Decoder) throws {
        let answer = try decoder.container(keyedBy: Key.self)
        workspaceId = try answer.decode(String.self, forKey: .workspaceId)
        guard answer.contains(.rotation) else { throw DecodingError.keyNotFound(Key.rotation, .init(codingPath: answer.codingPath, debugDescription: "not said")) }
        rotation = try answer.decodeNil(forKey: .rotation) ? nil : answer.decode(RotationView.self, forKey: .rotation)
        if let rotation, rotation.nodeId.isEmpty || rotation.targetEpoch == 0 {
            throw DecodingError.dataCorruptedError(forKey: .rotation, in: answer, debugDescription: "names no key change")
        }
    }
}

struct RotationStarted: Codable, Sendable { let rotation: RotationView }

struct RotationWorkNode: Decodable, Sendable {
    struct Version: Decodable, Sendable {
        let id: String
        let objectId: String
        let contentKeyEnvelope: String
        let contentSuite: UInt32
        let plaintextSize: String?
        /* Who signed the envelope being replaced. */
        var signer: Signer? = nil
        var signature: String? = nil
        /* A family record's re-key: its origin, carried into the next walk's (FamilyWalks). */
        var rekey: RekeyView? = nil
        /* Taken along by an earlier change as it was: nothing opened it. */
        var unopened: Bool? = nil
    }
    struct Share: Decodable, Sendable {
        let id: String
        let granteeUserId: String
        let grantee: ServedIdentity
        /* In a family folder, the record its maker signed (null for none): what the walk judges it by. */
        var record: RecordView? = nil
    }
    struct Link: Decodable, Sendable {
        let id: String
        let hasPassword: Bool
        let secretEnvelope: String?
        var kdfVersion: Int? = nil
        var record: RecordView? = nil
    }
    /* A family share's or link's record as served, Base64url. */
    struct RecordView: Decodable, Sendable {
        let statement: String
        let signature: String
        let granterMlDsaPublicKey: String
        var signed: SignedShareRecord { SignedShareRecord(statement: statement, signature: signature, granterMlDsaPublicKey: granterMlDsaPublicKey) }
    }
    let node: NodeView
    let depth: Int
    /* The versions whose records get the item's new key. */
    let versions: [Version]
    let shares: [Share]
    let links: [Link]
    /* The name record a member's batch replaced in this change, as it was. */
    struct NameBefore: Decodable, Sendable {
        let metadataVersion: UInt64
        let metadataEnvelope: String
        var metadataSigner: Signer? = nil
        var metadataSignature: String? = nil
        var metadataRekey: RekeyView? = nil
    }
    var nameBefore: NameBefore? = nil
    /* A file's past keys, in a change that carries them, and the earlier versions the server can't say the key of (`PastWork`). */
    var past: PastWork? = nil
    var unnamed: [Version] = []
    /*
     * Its name or a version is marked as one nothing opened: no key is tried on those (kept-cases.md, rule 9), and they go along
     * as they are where the item's key opens.
     */
    var marked: Bool { node.metadataUnopened == true || versions.contains { $0.unopened == true } }

    private enum Keys: String, CodingKey { case depth, versions, shares, links, nameBefore, history }

    init(from decoder: Decoder) throws {
        node = try NodeView(from: decoder)
        let extras = try decoder.container(keyedBy: Keys.self)
        depth = try extras.decodeIfPresent(Int.self, forKey: .depth) ?? 0
        past = try extras.decodeIfPresent(PastWork.self, forKey: .history)
        let leftAsTheyAre = Set(past?.unnamed.map { $0.lowercased() } ?? [])
        let all = try extras.decodeIfPresent([Version].self, forKey: .versions) ?? []
        versions = all.filter { !leftAsTheyAre.contains($0.id.lowercased()) }
        unnamed = all.filter { leftAsTheyAre.contains($0.id.lowercased()) }
        shares = try extras.decodeIfPresent([Share].self, forKey: .shares) ?? []
        links = try extras.decodeIfPresent([Link].self, forKey: .links) ?? []
        nameBefore = try extras.decodeIfPresent(NameBefore.self, forKey: .nameBefore)
    }
}

/*
 * Someone's public identity as the server serves it (a rotation's grantee, a share's grantee,
 * a report's operator): all four public keys and a version 2 or 3 identity's keys statement. A
 * version 1 identity has no ML-DSA key and no statement, and is trusted with nothing; only a
 * version 3 pin vouches for any of these.
 */
public struct ServedIdentity: Codable, Sendable {
    /* Raised by each succession. */
    public var keyVersion: UInt64? = nil
    public var identityVersion: Int? = nil
    public let encryptionPublicKey: String
    public let signingPublicKey: String
    public var mlDsaPublicKey: String? = nil
    public var kemPublicKey: String? = nil
    public var keysSignature: String? = nil
    /* The link from the keys they had before their own upgrade to larger ones. */
    public var upgrade: ServedUpgrade? = nil
}

struct RotationWork: Decodable, Sendable {
    let rotation: RotationView
    let nodes: [RotationWorkNode]
    let nextCursor: String?
    let done: Bool
}

/*
 * Where a walk asks for work next. A page applied whole is passed. One applied in part (a refusal,
 * children held back for a later batch) starts the work over, so parents come first. One nothing of
 * which was applied is passed too: what can't take new keys stays in the work for good and comes first in it,
 * so starting over there would hide everything after a page of it. Four rounds of the whole work in
 * a row with nothing applied, and the walk can't finish.
 */
struct WorkCursor {
    private(set) var after: String?
    private var idle = 0
    private var moved = false

    /* False once the walk can't finish. */
    mutating func next(applied: Int, of work: RotationWork) -> Bool {
        let asked = after
        if applied > 0 {
            (moved, idle) = (true, 0)
            after = applied == work.nodes.count ? work.nextCursor : nil
        } else {
            // A page that names itself as the next one is the last.
            after = work.nodes.isEmpty || work.nextCursor == asked ? nil : work.nextCursor
        }
        guard after == nil else { return true }
        defer { moved = false }
        idle = moved ? 0 : idle + 1
        return idle <= 3
    }
}

/* An item still in a change's work, as `updateFinishes` asks of it. */
struct LeftItem: Decodable {
    let id: String
    let parentId: String?
    let changeSeq: Int
}

/*
 * Whether only a newer version of the app can finish a change that stopped: every item still in its work (`left`, parents first) is
 * one the server last answered `unsupported`, at the change number it has now, or is inside such an item. The web and Android ask
 * the same (update-finishes-cases.json).
 */
func updateFinishes(_ left: [LeftItem], unsupported: [String: Int]) -> Bool {
    var waits: Set<String> = []
    for item in left {
        guard unsupported[item.id] == item.changeSeq || item.parentId.map(waits.contains) ?? false else { return false }
        waits.insert(item.id)
    }
    return !left.isEmpty
}

/*
 * A node of a walk's work as it opens under the keys it has now: its key, its name, and each version sealed again under its new one.
 * Nothing of it is nil that doesn't open, unless it may go along as it is: a part an earlier change marked, or one a look found
 * nothing opens (`CarriedParts`). A name as its sealed bytes, and a version whatever its envelope holds: what of them this version
 * of the app can't show, a later one's or damage, the change neither stops at nor drops, and a look says of it that it opens.
 */
struct OpenedWork {
    enum Name {
        case opened(Data)
        /* An earlier name, back in its place at the next version. */
        case back(Data, PutBackName)
        /* Nothing opens it: it goes along. */
        case carried
    }
    /* Nil when the node's present envelope opens for nobody and only former ones opened what is in it (`init(_:workspaceId:under:to:metadata:parts:kept:)`). */
    let key: Data?
    /* Nil when only the key is to be wrapped again. */
    private(set) var name: Name?
    /* Each version's envelope under the new key; nil for one that goes along. */
    private(set) var versions: [Data?] = []
    /* Something may have been left out of the look: what is kept for the item stays. */
    private(set) var hold = false
    /* Its key's envelope as it should have been, for one that named another epoch of its folder's than it was made under. */
    var before: Data?

    /* Throws when any of it doesn't open, or its key doesn't. */
    init(_ entry: RotationWorkNode, workspaceId ws: String, under parentKey: Data, held: Data?, to fresh: Data, metadata reads: Bool, parts: CarriedParts? = nil) throws {
        let node = entry.node
        // Sealed in a format this app doesn't read: never sealed again as if it were this one, whatever its bytes decode to.
        try node.checkEnvelopeSuite()
        let key = try held ?? nodeOpen(ctx: Self.context(of: node, in: ws), parentKey: parentKey, keyEnvelope: try base64urlDecode(value: node.keyEnvelope))
        self.key = key
        guard reads else { return }
        try read(entry, in: ws, parts: parts) { version, envelope in
            try metadataWordsOpen(ctx: MetadataContext(workspaceId: ws, nodeId: node.id, metadataVersion: version), nodeKey: key, envelope: envelope)
        } version: { ctx, suite, envelope in
            try versionRekey(ctx: ctx, suite: suite, oldKey: key, newKey: fresh, envelope: envelope)
        }
    }

    /*
     * The same for a node `init(_:workspaceId:under:held:to:metadata:parts:)` refused, with every key its folder and it have had
     * (`KeptSpares`, or a look's), each record by the one that opens it. Nil when something of it opens under none.
     */
    init?(_ entry: RotationWorkNode, workspaceId ws: String, under parentKey: Data?, to fresh: Data, metadata reads: Bool, parts: CarriedParts? = nil, kept: [KeptKeys]) {
        let node = entry.node
        guard (try? node.checkEnvelopeSuite()) != nil, let envelope = try? base64urlDecode(value: node.keyEnvelope) else { return nil }
        let ctx = Self.context(of: node, in: ws)
        let own = parentKey.flatMap { try? nodeOpen(ctx: ctx, parentKey: $0, keyEnvelope: envelope) } ?? kept.first { try $0.openNode(ctx: ctx, keyEnvelope: envelope) }
        key = own
        // Nothing goes along with an item whose key doesn't open. One looked at has a key that does, kept from before a move.
        guard own != nil || (reads && (parts != nil || !entry.marked)) else { return nil }
        guard reads else { return }
        func first<T>(_ under: (Data) throws -> T, _ former: (KeptKeys) throws -> T) throws -> T {
            guard let opened = own.flatMap({ try? under($0) }) ?? kept.first(former) else { throw CoreError.Sealed(message: "") }
            return opened
        }
        do {
            try read(entry, in: ws, parts: parts) { version, envelope in
                let ctx = MetadataContext(workspaceId: ws, nodeId: node.id, metadataVersion: version)
                return try first { try metadataWordsOpen(ctx: ctx, nodeKey: $0, envelope: envelope) } _: { try $0.openMetadataWords(ctx: ctx, keyEpoch: node.keyEpoch, envelope: envelope) }
            } version: { ctx, suite, envelope in
                try first { try versionRekey(ctx: ctx, suite: suite, oldKey: $0, newKey: fresh, envelope: envelope) } _: {
                    try $0.rekeyVersion(ctx: ctx, keyEpoch: node.keyEpoch, suite: suite, newKey: fresh, envelope: envelope)
                }
            }
        } catch { return nil }
    }

    static func context(of node: NodeView, in ws: String) -> NodeKeyContext {
        NodeKeyContext(workspaceId: ws, nodeId: node.id, parentId: node.parentId ?? ws, parentKeyEpoch: node.parentKeyEpoch, keyEpoch: node.keyEpoch)
    }

    private mutating func read(_ entry: RotationWorkNode, in ws: String, parts: CarriedParts?, name open: (UInt64, Data) throws -> Data,
                               version rekey: (VersionContext, UInt32, Data) throws -> Data) throws {
        let node = entry.node
        hold = parts?.hold ?? false
        let marked = node.metadataUnopened == true
        if !marked, let opened = try? open(node.metadataVersion, try base64urlDecode(value: node.metadataEnvelope)) { name = .opened(opened) }
        else if let back = parts?.putBack { name = .back(try open(back.metadataVersion, back.envelope), back) }
        else if marked || parts?.name == true { name = .carried }
        else { throw CoreError.Sealed(message: "") }
        let along = Set(parts?.versions.map { $0.lowercased() } ?? [])
        for version in entry.versions {
            let ctx = VersionContext(workspaceId: ws, nodeId: node.id, versionId: version.id, objectId: version.objectId)
            let sealed = version.unopened == true ? nil : try? rekey(ctx, version.contentSuite, try base64urlDecode(value: version.contentKeyEnvelope))
            guard sealed != nil || version.unopened == true || along.contains(version.id.lowercased()) else { throw CoreError.Sealed(message: "") }
            versions.append(sealed)
        }
    }
}

/* A node a rotation on this device re-keyed: its applied epoch, and the key its unreached children are wrapped under. */
struct RotatedKey: Sendable {
    /* The item whose rotation re-keyed it: when that rotation ends, nothing is wrapped under the previous key any more. */
    let root: String
    let epoch: UInt64
    let previousEpoch: UInt64
    let previousKey: Data
}

struct RotationResults: Decodable, Sendable {
    struct Result: Decodable, Sendable {
        let id: String
        let status: String
    }
    let results: [Result]
}

public enum RotationError: Error, LocalizedError {
    case stuck
    /* Whom this person trusts didn't load: nothing is re-signed blind, and the rotation waits to be tried again. */
    case untrusted
    /* The same, since a part of the account doesn't open (`AccountPartUnopened.lasting`): still tried again, and said. */
    case unopened
    /* Another item's key change runs, and couldn't be finished here: the server runs one at a time in a drive. */
    case blocked
    /* Everything else has its new keys: what is left the server takes only from a newer version of the app. */
    case outdated
    public var errorDescription: String? {
        switch self {
        case .stuck: "The rotation could not finish. Try again."
        case .untrusted: "HushOS couldn’t check who wrote it, so nothing was changed. It tries again later."
        case .unopened: AccountPartUnopened(lasting: true).errorDescription
        case .blocked: "Another key change in your drive has to finish first."
        case .outdated: WalkStopped.outdated.message
        }
    }
}

/* The top of a key change: an item, or only its id when this device never saw it (the server's work says the rest). */
public struct RekeyRoot: Sendable {
    /* Lowercased. */
    public let id: String
    let workspaceId: String
    public internal(set) var parentId: String?
    var isFolder: Bool?
    public let name: String?
    /* Only goes on with the change already running of it, whichever device began that; begins none. */
    var running = false

    public init(_ item: Opened) {
        (id, workspaceId, parentId, isFolder, name) = (item.id.lowercased(), item.node.workspaceId, item.node.parentId, item.isFolder, item.name)
    }

    init(id: String, in workspaceId: String) {
        (self.id, self.workspaceId, parentId, isFolder, name) = (id.lowercased(), workspaceId, nil, nil, nil)
    }
}

/* The item a rotation was asked for is deleted for good. */
private struct RotationItemGone: Error {}

/* What a rotation did: how many nodes it re-sealed, and why any person's share was not sealed again (each once). */
public struct RotationOutcome: Sendable {
    public var rotated = 0
    public var skipped: [String] = []
    /* The item itself was set aside: nothing opens it, and it has no new keys. */
    var aside = false
    /* The shares are still to be sealed again, and will be without anybody asking (`ResealPending`). */
    public var unfinished = false

    func joined(_ more: RotationOutcome) -> RotationOutcome {
        RotationOutcome(rotated: rotated + more.rotated, skipped: skipped + more.skipped.filter { !skipped.contains($0) }, aside: aside || more.aside,
                        unfinished: unfinished || more.unfinished)
    }
}

extension RotationWorkNode {
    /* The shares to seal again: only those the ledger says the owner made on this node. */
    func ledgerShares(_ ledger: SharingLedger) -> [Share] {
        shares.filter { ledger.holdsShare(node: node.id, grantee: $0.granteeUserId) }
    }

    /* Whether the ledger holds every share and link listed for this node. */
    func holdsAll(_ ledger: SharingLedger) -> Bool { ledgerShares(ledger).count == shares.count && ledgerLinks(ledger).count == links.count }

    /* The links to seal again: only those the ledger says were made for this node. */
    func ledgerLinks(_ ledger: SharingLedger) -> [Link] {
        links.filter { ledger.holdsLink($0.id, node: node.id) }
    }
}

/*
 * The nodes of a batch that may be sealed now: none whose parent is in the same batch (its fresh key would still be
 * pending, so the server could take the child and refuse the parent). The server applies each node of a batch on its
 * own, so another device walking the same rotation can win the parent while this one wins the child, sealed under a
 * fresh key this device then drops: lost to everyone, and both devices aim at the same epoch, so the server can't tell
 * the two keys apart. Parents come first in the work, so a later batch brings each deferred child once its parent's key
 * is confirmed (committed here, or the other device's, read from the server). Siblings still go together.
 */
func deferChildren(_ nodes: [RotationWorkNode]) -> [RotationWorkNode] {
    let inBatch = Set(nodes.map { $0.node.id.lowercased() })
    return nodes.filter { entry in entry.node.parentId.map { !inBatch.contains($0.lowercased()) } ?? true }
}

/*
 * The most a rotation request's body may weigh (ROTATION_REQUEST_BYTES on the web). A batch is sent in parts up to
 * this size, in order, each node whole: a page of widely shared files runs to megabytes (a hybrid share is about
 * 6 KB) and the server applies each node on its own. A node heavier than this goes alone; the server's cap takes the
 * heaviest node its schema allows.
 */
let rotationRequestBytes = 4 * 1024 * 1024

func rotationParts(workspaceId: String, nodes: [[String: Any]], limit: Int = rotationRequestBytes) throws -> [[[String: Any]]] {
    let empty = try JSONSerialization.data(withJSONObject: ["workspaceId": workspaceId, "nodes": [Any]()]).count
    var parts: [[[String: Any]]] = []
    var part: [[String: Any]] = []
    var size = empty
    for node in nodes {
        let weight = try JSONSerialization.data(withJSONObject: node).count
        // A node after the first in a part costs its separating comma too.
        if !part.isEmpty && size + 1 + weight > limit {
            parts.append(part)
            part = []
            size = empty
        }
        size += (part.isEmpty ? 0 : 1) + weight
        part.append(node)
    }
    if !part.isEmpty { parts.append(part) }
    return parts
}

extension DriveAPI {
    /*
     * `frozen`: for an item set aside, which opens after all. Without it the server ends the change at once, with nothing done, and
     * that would be taken for new keys. `repair`: to put back what a key change replaced (Vault+Replaced), a family manager's alone.
     * Its 404 lets go of a change that is owed (`rotateInTurn`), so one that isn't the server's own is no answer.
     */
    func startRotation(workspaceId: String, nodeId: String, frozen: Bool = false, repair: Bool = false) async throws -> RotationView {
        var body: [String: Any] = ["workspaceId": workspaceId]
        if frozen { body["frozen"] = true }
        if repair { body["repair"] = true }
        return try await performPublic(try mutationPublic("/nodes/\(nodeId)/rotation", body: body), as: RotationStarted.self, certain: true).rotation
    }

    func rotationWork(workspaceId: String, nodeId: String, after: String?) async throws -> RotationWork {
        var query = [URLQueryItem(name: "workspaceId", value: workspaceId), knowsPastKeys]
        if let after { query.append(URLQueryItem(name: "after", value: after)) }
        return try await performPublic(try requestPublic("/nodes/\(nodeId)/rotation/work", query: query), as: RotationWork.self)
    }

    func rotateNodes(workspaceId: String, nodeId: String, nodes: [[String: Any]]) async throws -> [RotationResults.Result] {
        try await performPublic(try mutationPublic("/nodes/\(nodeId)/rotation/nodes", query: [knowsPastKeys], body: ["workspaceId": workspaceId, "nodes": nodes]), as: RotationResults.self).results
    }
}

/* How long a grant the ledger doesn't hold keeps its node waiting, from when this device first met it in a key change. */
let unknownGrantWait: TimeInterval = 10 * 60

extension Vault {
    /* Whether every one of these grants has been unknown to the ledger for longer than that; each first met now is noted. */
    func grantsLongUnknown(_ ids: [String]) -> Bool {
        let now = grantClock()
        return ids.map { id in unknownGrants[id.lowercased()] ?? { unknownGrants[id.lowercased()] = now; return now }() }
            .allSatisfy { now.timeIntervalSince($0) > unknownGrantWait }
    }

    /* For tests: the clock grants are timed by. */
    func setGrantClock(_ clock: @escaping @Sendable () -> Date) { grantClock = clock }
}

extension Vault {
    /*
     * Whether a grantee is left out of a rotation for `error`: only a verdict on them (their account changed, they're
     * not in Contacts, they can't be sealed to, a succession not followed), never a failure that says nothing about
     * them, which a later attempt may not meet.
     */
    static func leavesOut(_ error: Error) -> Bool {
        if error is AccountChangedError { return true }
        guard let contact = error as? ContactError else { return false }
        switch contact {
        case .unpinned, .changed, .notUpgraded, .notFollowed: return true
        case .moved, .message: return false
        }
    }

    /*
     * Rotates the subtree under `item`. Shares the pins no longer vouch for are left out and
     * named in the outcome, so the person sees who lost access, rather than sealing to X25519
     * alone or to a key nobody checked.
     *
     * In a write's turn, the drive caught up with the server: a batch of the catalogue's rows opening away from the actor never
     * meets a key this walk stages or commits, and files nothing over it (Vault+Batch). The turn is let go between two batches
     * whenever another write or a sync waits for it, and the walk goes on after them as one that stopped there would.
     */
    public func rotate(_ item: Opened, progress: @Sendable (Int) -> Void = { _ in }) async throws -> RotationOutcome {
        var sent = false
        return try await changeKeys(of: RekeyRoot(opened[item.ref] ?? item), owedOnly: false, sent: &sent, progress: progress) ?? RotationOutcome()
    }

    /*
     * The change of keys that stopped shares and links of `root` owe (`RotationsOwed`), crossed off once done: nothing when it
     * owes none by the time this walk has its turn.
     */
    public func changeKeys(of root: RekeyRoot) async -> KeyChange {
        var sent = false
        do { return try await changeKeys(of: root, owedOnly: true, sent: &sent) { _ in }.map { .done($0) } ?? .nothing } catch {
            return .stopped(error, sent: sent, kept: rotationsOwed.keeps(Set(owed(root).map(\.token))))
        }
    }

    /* Every item still owing one, oldest first: as it is held here, or by its id alone. */
    func keyChangesOwed() -> [RekeyRoot] {
        guard let workspaceId = workspace?.workspaceId else { return [] }
        var seen: Set<String> = []
        return rotationsOwed.entries(in: workspaceId).filter { seen.insert($0.nodeId).inserted }.map { root(of: $0.nodeId, in: workspaceId) }
    }

    /* Whether a share or a link that stopped owes it, rather than a key this device put back, which nobody is told of. */
    func owedForAStop(_ root: RekeyRoot) -> Bool { owed(root).contains { $0.quiet != true } }

    func root(of id: String, in workspaceId: String) -> RekeyRoot {
        opened[NodeRef(workspaceId: workspaceId, nodeId: id)].map(RekeyRoot.init) ?? RekeyRoot(id: id, in: workspaceId)
    }

    private func owed(_ root: RekeyRoot) -> [RotationsOwed.Entry] { rotationsOwed.entries(in: root.workspaceId).filter { $0.nodeId == root.id } }

    private func changeKeys(of root: RekeyRoot, owedOnly: Bool, sent: inout Bool, progress: @Sendable (Int) -> Void) async throws -> RotationOutcome? {
        var outcome: RotationOutcome?
        // The other item whose change this walk finished first.
        var finished: String?
        var rounds = 0
        var spares = KeptSpares()
        var look: WalkLook?
        while true {
            // Asked for by the last turn: read between two, so none waits for it.
            try await spares.load(self, in: root.workspaceId, root: root.id)
            if var wanted = look, wanted.walk.wanted() {
                // The next turn reads the work from its top, whatever they said.
                _ = try await takeLooks(&wanted)
                look = wanted
            }
            let part = try await inWriteTurn { () async throws -> (RotationOutcome, done: Bool)? in
                if root.running {
                    guard let running = try await api.runningRotation(in: root.workspaceId).rotation, running.nodeId.lowercased() == root.id else { return outcome.map { ($0, done: true) } }
                } else if owedOnly, owed(root).isEmpty { return nil }
                do {
                    let before = outcome?.rotated ?? 0
                    return try await rotateInTurn(root, sent: &sent, finished: &finished, spares: &spares, look: &look) { progress(before + $0) }
                } catch is RotationItemGone {
                    // Deleted for good: there is nothing left to open with the keys it had.
                    rotationsOwed.remove(Set(owed(root).map(\.token)))
                    return (RotationOutcome(), done: true)
                }
            }
            guard let (more, done) = part else { return outcome }
            outcome = outcome.map { $0.joined(more) } ?? more
            // Done, and something still owed: stopped after this change's top was sealed, so another change goes round for it.
            // A server that goes on saying done with nothing sealed is no reason to go round for ever.
            guard done else { continue }
            rounds += 1
            if !owedOnly || root.running { return outcome }
            if rounds == 8 { throw RotationError.stuck }
        }
    }

    /*
     * What the server answers to `ask`, or nil when it says that what was asked about doesn't exist. While it refuses the whole
     * drive it says that of everything in it, so after the first time the drive's feed is asked for, then the same once more.
     * What it says of the thing itself then is thrown as it is. A no to the question about the drive is none about the thing:
     * that one, like no answer to either, is thrown as an answer that didn't come, and nothing is let go of or counts as refused.
     */
    func unlessGone<T: Sendable>(in workspaceId: String, _ ask: @Sendable () async throws -> T) async throws -> T? {
        do { return try await ask() } catch DriveAPIError.notFound {}
        let unclear = DriveAPIError.transport(DriveAPIError.noReply)
        do { _ = try await ownChanges(workspaceId, since: 0, limit: 1) } catch { throw unclear }
        do { return try await ask() } catch DriveAPIError.notFound { return nil } catch { throw Self.saysOfIt(error) ? error : unclear }
    }

    /* Whether `error` is the server's word on what was asked of it, rather than one about the request or the way there. */
    private static func saysOfIt(_ error: Error) -> Bool {
        switch error {
        case DriveAPIError.held, DriveAPIError.forbidden, DriveAPIError.rotating, DriveAPIError.trashed, DriveAPIError.stale, DriveAPIError.conflicted, DriveAPIError.server(409, _): true
        default: false
        }
    }

    /*
     * One turn's share of the walk: to its end, or up to a batch after which someone else waits for the turn (`done` false).
     *
     * The server runs one key change at a time in a drive. Another item's that a device began and left (the app ended, a tab
     * closed) is walked to its end here first, as any device may, rather than keeping this one waiting for a device that may
     * never come back; one that can't be finished here blocks this one (`RotationError.blocked`).
     */
    private func rotateInTurn(_ root: RekeyRoot, sent: inout Bool, finished: inout String?, spares: inout KeptSpares, look: inout WalkLook?,
                              progress: @Sendable (Int) -> Void) async throws -> (RotationOutcome, done: Bool) {
        // A family folder's walk goes only through the area ledger (iOS 4): never this personal rotation.
        try refuseFamilyWrite(root.workspaceId)
        // Every record is checked as it was before it is signed again: without whom to trust, nothing starts.
        // This account's own keys first, as the server has them now: an identity another device replaced or upgraded would seal
        // shares the server refuses, and what its keys signed is judged by the ones in use.
        let own: IdentityKeys
        do { own = try await servedIdentityKeys() } catch { throw AccountPartUnopened.words(error) == nil ? error : RotationError.unopened }
        let trusted: TrustedSigners
        do { trusted = try await signers() } catch {
            // Locked or signed out meanwhile: no word about whom to trust.
            if error is SessionOver { throw error }
            throw AccountPartUnopened.words(error) == nil ? RotationError.untrusted : .unopened
        }
        // Whether a change of this item runs already: one started before a stop may have given its key to the person stopped.
        // Without an answer it may, so the change started below answers for no stop but by its top sealed here.
        let standing = Set(owed(root).map(\.token))
        let before = standing.isEmpty ? nil : try? await api.runningRotation(in: root.workspaceId)
        let started: RotationView?
        // Set aside, and it opens after all: its change is begun as one.
        let frozen = owed(root).contains { $0.thaws == true } || opened[NodeRef(workspaceId: root.workspaceId, nodeId: root.id)]?.node.frozen == true
        do {
            let asked = try await unlessGone(in: root.workspaceId) { [api] in try await api.startRotation(workspaceId: root.workspaceId, nodeId: root.id, frozen: frozen) }
            guard let asked else { throw RotationItemGone() }
            started = asked
        } catch DriveAPIError.rotating { started = nil }
        if let started, let before, !Self.runs(root, started.targetEpoch, before) { startedAfresh[Self.change(root, started.targetEpoch)] = standing }
        guard let started else {
            guard let other = try await api.runningRotation(in: root.workspaceId).rotation, other.nodeId.lowercased() != root.id, other.nodeId != finished else { throw RotationError.blocked }
            do {
                let left = self.root(of: other.nodeId, in: root.workspaceId)
                // Nothing of this item, whatever goes out of that one.
                var sentOfIt = false
                var outcome = RotationOutcome()
                if try await walk(left, other, trusted, own, outcome: &outcome, sent: &sentOfIt, spares: &spares, look: &look, progress: { _ in }) { finished = other.nodeId }
                return (RotationOutcome(skipped: outcome.skipped), done: false)
            } catch let error where !OwedRetry.passes(error) {
                throw RotationError.blocked
            }
        }
        // What the batches the server took came to, kept when the change then turns out to have ended elsewhere: whoever they
        // left out has lost access, and their owner is told.
        var outcome = RotationOutcome()
        do {
            let done = try await walk(root, started, trusted, own, outcome: &outcome, sent: &sent, spares: &spares, look: &look, progress: progress)
            if done { startedAfresh[Self.change(root, started.targetEpoch)] = nil }
            return (outcome, done)
        } catch let error where Self.mayHaveEnded(error) {
            // Refused as no key change running (404), or no answer at all: another device (the web, say) may have walked this one
            // to its end meanwhile (the server ends one only once every item under it has its key). Asked again; ended there, it is
            // ended here too. It answers for the stops whose top was sealed here, and for those before it if it was started after
            // them, with none of this item's running: else whoever began it may have read the share stopped.
            guard let running = try? await api.runningRotation(in: root.workspaceId), !Self.runs(root, started.targetEpoch, running) else { throw error }
            let afresh = startedAfresh.removeValue(forKey: Self.change(root, started.targetEpoch)) ?? []
            rotationsOwed.remove(afresh.union(owed(root).filter { $0.epoch == started.targetEpoch }.map(\.token)))
            // Envelopes changed under it elsewhere: it and all it holds are read again from the server, and no key from before the
            // change is kept for it.
            let ws = root.workspaceId.lowercased()
            dropRows(under: root.id, in: ws)
            for (id, kept) in rotatedKeys.values(in: ws) where kept.root.lowercased() == root.id.lowercased() { rotatedKeys[NodeRef(workspaceId: ws, nodeId: id)] = nil }
            catalogueState = .idle
            return (outcome, done: true)
        }
    }

    /*
     * The rows of `rootId` and of everything held under it, read again from the server when they are next asked for: under its
     * folder's new key, a row from before is refused at every write. One whose folders above aren't all known goes with them.
     */
    private func dropRows(under rootId: String, in workspaceId: String) {
        let rows = opened.values(in: workspaceId)
        for id in rows.keys {
            var seen: Set<String> = []
            var above: String? = id
            while let at = above {
                let parent = rows[at].map { $0.node.parentId } ?? lastSeen(at)
                if at == rootId.lowercased() || !seen.insert(at).inserted || (rows[at] == nil && parent == nil) {
                    opened[NodeRef(workspaceId: workspaceId, nodeId: id)] = nil
                    break
                }
                above = parent?.lowercased()
            }
        }
    }

    private static func change(_ root: RekeyRoot, _ target: UInt64) -> String { "\(root.workspaceId.lowercased())/\(root.id.lowercased())/\(target)" }

    /* Whether the drive as the server showed it runs the change of `root` to `target`. */
    private static func runs(_ root: RekeyRoot, _ target: UInt64, _ running: RunningRotation) -> Bool {
        running.rotation.map { $0.nodeId.lowercased() == root.id.lowercased() && $0.targetEpoch == target } ?? false
    }

    /* A batch or a look that says nothing of the change itself: the route's 404 (no change running), or no answer. */
    static func mayHaveEnded(_ error: Error) -> Bool {
        switch error {
        case DriveAPIError.notFound, DriveAPIError.transport: true
        default: error is URLError
        }
    }

    /* The walk itself; whether it is done. `outcome` holds what the server took so far, whatever then stops it. */
    private func walk(_ given: RekeyRoot, _ started: RotationView, _ trusted: TrustedSigners, _ own: IdentityKeys, outcome: inout RotationOutcome, sent: inout Bool,
                      spares: inout KeptSpares, look saved: inout WalkLook?, progress: @Sendable (Int) -> Void) async throws -> Bool {
        let (ws, rootId) = (given.workspaceId, given.id)
        // The stops in effect as this turn began, before whom to seal to is read: none lands before the turn is let go.
        let standing = Set(owed(given).map(\.token))
        // One set aside owes nothing here: nobody opens it, and it gets new keys when it does.
        func finished(aside: Bool = false) {
            rotationsOwed.remove(Set(owed(given).filter { $0.epoch == started.targetEpoch }.map(\.token)).union(aside ? standing : []))
        }
        var root = given
        if root.isFolder == nil {
            // Never seen here: the server hands out the top first, so its row says where it sits. Past it, it is a folder.
            let work = try await api.rotationWork(workspaceId: ws, nodeId: rootId, after: nil)
            if work.done {
                // Set aside in a turn before this one, which ended the change.
                outcome.aside = saved.map { $0.isOf(rootId, started.targetEpoch) && $0.ownAside } ?? false
                finished(aside: outcome.aside)
                return true
            }
            let row = work.nodes.first { $0.node.id.lowercased() == rootId }?.node
            (root.isFolder, root.parentId) = (row?.isFolder ?? true, row?.parentId)
        }
        let target = started.targetEpoch
        let before = saved.flatMap { $0.isOf(rootId, target) ? $0 : nil }
        var look = before.flatMap { $0.signer == own.signingPublicKey ? $0 : nil } ?? WalkLook(in: ws, of: rootId, to: target, signer: own.signingPublicKey)
        if before?.ownAside == true { look.ownAside = true }
        defer { saved = look }
        // The root's chain must be open: its parent key is what the new root key wraps under.
        // That chain and nothing beside it: an item that doesn't open in the same folder has no part in this.
        // In the Trash a folder isn't listed: the folder above it is, or the keys are the ones the catalogue holds.
        var chain = [root.isFolder == true ? rootId : nil, root.parentId].compactMap { $0 }
        var rows: [NodeView] = []
        while let folder = chain.first {
            do { rows = try await openWalkChain(folder, in: ws); break } catch DriveAPIError.trashed { chain.removeFirst() }
        }
        // The pins and the ledger are only needed for shares and links: a subtree with none never asks for them.
        var sharing: (pins: [String: ContactPin], ledger: SharingLedger)?
        var granteeKeys: [String: SealTo] = [:]
        var epochs: [String: UInt64] = opened.values(in: ws).mapValues { $0.node.keyEpoch }
        var previous: [String: (epoch: UInt64, key: Data)] = [:]
        // What an earlier run of this rotation already had applied: those nodes are at their new epoch, and the keys
        // before it still open what that run didn't reach (the rows in `opened` were read again, or will be).
        for (id, kept) in rotatedKeys.values(in: ws) {
            // A row read since at another epoch (another device went on) is what holds: the kept key is stale.
            if let row = opened[ref(id)], row.node.keyEpoch != kept.epoch { rotatedKeys[ref(id)] = nil; continue }
            epochs[id] = kept.epoch
            previous[id] = (kept.previousEpoch, kept.previousKey)
        }
        var cursor = WorkCursor()
        var touched: Set<String> = [rootId]
        func ref(_ id: String) -> NodeRef { NodeRef(workspaceId: ws, nodeId: id) }

        func parentKey(_ parentId: String?, at epoch: UInt64) -> Data? {
            guard let parentId else { return workspaceKeyData() }
            if epochs[parentId] == epoch, let key = nodeKeys[ref(parentId)] { return key }
            if let prev = previous[parentId], prev.epoch == epoch { return prev.key }
            return nil
        }

        // A folder's key as the server holds it, opened from its row (as the server lists it now): one re-keyed with a key this walk
        // never made (another device's batch won it, this one's coming back stale, or another device's run got there first), or one
        // whose name nothing opens, which `open` keeps nothing of. The key before stays beside it for the children still wrapped
        // under that: the one this device held, or the one served.
        func adoptServedKey(from row: NodeView) {
            let parentId = row.id.lowercased()
            guard row.workspaceId.lowercased() == ws.lowercased(), (try? row.checkEnvelopeSuite()) != nil,
                  nodeKeys[ref(parentId)] == nil || (epochs[parentId] ?? 0) < row.keyEpoch,
                  let under = parentKey(row.parentId, at: row.parentKeyEpoch),
                  let envelope = try? base64urlDecode(value: row.keyEnvelope),
                  let key = try? nodeOpen(
                      ctx: NodeKeyContext(workspaceId: ws, nodeId: parentId, parentId: row.parentId ?? ws, parentKeyEpoch: row.parentKeyEpoch, keyEpoch: row.keyEpoch),
                      parentKey: under, keyEnvelope: envelope
                  )
            else { return }
            if let held = nodeKeys[ref(parentId)], let heldEpoch = epochs[parentId] {
                previous[parentId] = (heldEpoch, held)
                rotatedKeys[ref(parentId)] = RotatedKey(root: rootId, epoch: row.keyEpoch, previousEpoch: heldEpoch, previousKey: held)
            } else {
                keepPreviousKey(of: row, key: key)
                previous[parentId] = rotatedKeys[ref(parentId)].map { ($0.previousEpoch, $0.previousKey) }
            }
            nodeKeys[ref(parentId)] = key
            epochs[parentId] = row.keyEpoch
            // Its row (at the old epoch) is read again; the catalogue lists children through it.
            opened[ref(parentId)] = nil
            touched.insert(parentId)
            catalogueState = .idle
        }
        for row in rows { adoptServedKey(from: row) }

        while true {
            let work = try await api.rotationWork(workspaceId: ws, nodeId: rootId, after: cursor.after)
            if work.done { break }
            if work.nodes.isEmpty {
                if !cursor.next(applied: 0, of: work) {
                    // Nothing more can take new keys: the change's own item set aside where a folder above it is why, else the walk can't finish.
                    guard try await setOwnItemAside(&look) else { throw try await updateFinishes(look) ? RotationError.outdated : .stuck }
                    cursor = WorkCursor()
                }
                continue
            }
            let ready = deferChildren(work.nodes)
            for parentId in Set(ready.compactMap(\.node.parentId)) where opened[ref(parentId)] == nil && epochs[parentId] == nil {
                for row in (try? await openWalkChain(parentId, in: ws)) ?? [] {
                    let id = row.id.lowercased()
                    if epochs[id] == nil, let known = opened[ref(id)] { epochs[id] = known.node.keyEpoch }
                    // Re-keyed by a run the app's end stopped: the key before it, served beside the new one, opens what that run didn't reach.
                    if previous[id] == nil, let kept = rotatedKeys[ref(id)] { previous[id] = (kept.previousEpoch, kept.previousKey) }
                    adoptServedKey(from: row)
                }
            }
            for parentId in Set(ready.filter { $0.node.id.lowercased() != rootId }.compactMap(\.node.parentId)) where parentKey(parentId, at: target) == nil {
                guard let served = try? await api.children(of: parentId, workspaceId: ws, after: nil).folder else { continue }
                adoptServedKey(from: served)
            }
            var batch: [[String: Any]] = []
            // What each node of this batch held before it was given a key here: a key becomes the node's own only once the
            // server applied the batch. Whatever stops it (a grantee check that isn't a verdict, a failure while sealing, a
            // dropped send) or refuses a node, those nodes get their old keys back, so the vault is as it was and a retry
            // walks them again from the keys the server holds (the web drops a stopped batch's keys the same way).
            var staged: [String: (key: Data?, epoch: UInt64?, previous: (epoch: UInt64, key: Data)?)] = [:]
            func stage(_ id: String) {
                if staged[id] == nil { staged[id] = (nodeKeys[ref(id)], epochs[id], previous[id]) }
            }
            func unstage(_ ids: some Sequence<String>) {
                for id in ids {
                    guard let held = staged[id] else { continue }
                    nodeKeys[ref(id)] = held.key
                    epochs[id] = held.epoch
                    previous[id] = held.previous
                }
            }
            // Whom each node was sealed again without, and why: said only of a node the server took from here. One another device
            // sealed first may have kept them.
            var leftOut: [String: [String]] = [:]
            // The nodes of this batch given a key made here, not only wrapped again.
            var sealedAfresh: Set<String> = []
            var sending = false
            // Whether the server refused an item that shares were sealed for.
            var refused = false
            var applied = 0
            do {
            for entry in ready {
                let node = entry.node
                // Work for another workspace is not this subtree's.
                guard node.workspaceId.lowercased() == ws.lowercased() else { continue }
                touched.insert(node.id)
                // The folder's key as it is now: at the target, or above it for one made while the change ran. The top's own folder may
                // have had new keys since the top was wrapped under it (one set aside, that opened again).
                let newParentEpoch = max(node.id.lowercased() == rootId ? node.parentKeyEpoch : target, node.parentId.flatMap { epochs[$0] } ?? 0)
                let wrappedUnder = parentKey(node.parentId, at: node.parentKeyEpoch)
                guard let wrapUnder = parentKey(node.parentId, at: newParentEpoch) else {
                    // Its folder is what doesn't open.
                    if let folder = node.parentId { look.shut(folder) }
                    continue
                }
                // Everything of it is opened before anything is sealed. One that doesn't open can't be sealed again: it waits with
                // what it holds, as the web's does, and the rest get their keys (`WorkCursor` says when only such are left).
                let held = epochs[node.id] == node.keyEpoch ? nodeKeys[ref(node.id)] : nil
                let reads = node.keyEpoch < target
                let looked = look.parts(of: node)
                let fresh = try randomBytes(length: 32)
                // The kept keys it was tried with.
                var tried: [KeptKeys] = looked.map { [$0.keys] } ?? []
                func opened(with kept: [KeptKeys]) -> OpenedWork? {
                    if let opened = OpenedWork(entry, workspaceId: ws, under: wrappedUnder, to: fresh, metadata: reads, parts: looked?.parts, kept: kept) { return opened }
                    // Under an earlier label than its folder's present key, that key is tried too: what an Android phone up to 1.15.1
                    // wrote while its own key change had the folder's batch out. Only a holder of the present key could have made
                    // such a wrap. Counted once its name and every version open, whatever its epoch, and wrapped below under the
                    // label it truly has; otherwise it waits as one that doesn't open.
                    guard !entry.marked, node.parentKeyEpoch < target, node.id.lowercased() != rootId, wrapUnder != wrappedUnder else { return nil }
                    guard var opened = try? OpenedWork(entry, workspaceId: ws, under: wrapUnder, held: nil, to: fresh, metadata: true) else { return nil }
                    // Wrapped as it should have been, for the server to keep as its envelope before: a device that resumes the walk
                    // opens what is still under that key with it.
                    if reads, let wrappedUnder { opened.before = opened.key.flatMap { try? nodeWrap(ctx: OpenedWork.context(of: node, in: ws), parentKey: wrappedUnder, nodeKey: $0) } }
                    return opened
                }
                var opens = wrappedUnder.flatMap { try? OpenedWork(entry, workspaceId: ws, under: $0, held: held, to: fresh, metadata: reads, parts: looked?.parts) }
                if opens == nil, let looked { opens = opened(with: [looked.keys]) }
                if opens == nil {
                    // Not broken before it was looked at with everything kept for it, and every key it and its folder have had was
                    // tried: those are read first, in no turn, once this batch is through.
                    if look.failed(node) { continue }
                    guard let kept = spares.around(node) else { continue }
                    opens = opened(with: kept)
                    tried = kept
                }
                guard let opens else { continue }
                var wire: [String: Any] = ["id": node.id, "changeSeq": node.changeSeq ?? 0, "parentKeyEpoch": newParentEpoch]
                if !reads {
                    guard let old = opens.key else { continue }
                    // Already at the target, only wrapped under an unrotated parent: the same key, rewrapped.
                    let envelope = try nodeWrap(
                        ctx: NodeKeyContext(workspaceId: ws, nodeId: node.id, parentId: node.parentId ?? ws, parentKeyEpoch: newParentEpoch, keyEpoch: node.keyEpoch),
                        parentKey: wrapUnder, nodeKey: old
                    )
                    wire["keyEnvelope"] = base64urlEncode(bytes: envelope)
                    wire["rotated"] = NSNull()
                    stage(node.id)
                    nodeKeys[ref(node.id)] = old
                    epochs[node.id] = node.keyEpoch
                    batch.append(wire)
                    continue
                }
                let envelope = try nodeWrap(
                    ctx: NodeKeyContext(workspaceId: ws, nodeId: node.id, parentId: node.parentId ?? ws, parentKeyEpoch: newParentEpoch, keyEpoch: target),
                    parentKey: wrapUnder, nodeKey: fresh
                )
                // A name nothing opens goes along as it is: the server keeps it, with its writer's signature.
                var rotated: [String: Any] = ["metadataEnvelope": NSNull(), "metadataSignature": NSNull(), "metadataRekey": NSNull()]
                // Re-sealed here, so signed here: by the account running the rotation, over the unchanged metadata version,
                // ordinary only when the record verified as it was and re-sealed otherwise, so a rotation launders nothing.
                let name: (words: Data, version: UInt64, prior: Integrity)?
                switch opens.name {
                case .opened(let words): name = (words, node.metadataVersion, TrustedSigners.unjudgedPrior(node.metadataSignature) ?? trusted.metadata(of: node))
                case .back(let words, let kept):
                    name = (words, node.metadataVersion + 1, kept.prior)
                    rotated["metadataFromKept"] = kept.metadataVersion
                case .carried: name = nil
                case nil: continue
                }
                if let name {
                    let envelope = try metadataWordsSeal(ctx: MetadataContext(workspaceId: ws, nodeId: node.id, metadataVersion: name.version), nodeKey: fresh, words: name.words)
                    rotated["metadataEnvelope"] = base64urlEncode(bytes: envelope)
                    rotated["metadataSignature"] = try await signMetadata(workspaceId: ws, nodeId: node.id, kind: node.isFolder ? .folder : .file,
                                                                          version: name.version, envelope: envelope, signing: .after(name.prior))
                }
                var versions: [[String: Any]] = []
                for (version, resealed) in zip(entry.versions, opens.versions) {
                    guard let resealed else {
                        versions.append(["id": version.id, "contentKeyEnvelope": NSNull(), "signature": NSNull(), "rekey": NSNull()])
                        continue
                    }
                    let prior = TrustedSigners.unjudgedPrior(version.signature) ?? trusted.version(id: version.id, objectId: version.objectId, contentSuite: version.contentSuite,
                                                contentKeyEnvelope: version.contentKeyEnvelope, signer: version.signer, signature: version.signature, of: node)
                    let signature = try await signVersion(workspaceId: ws, nodeId: node.id, versionId: version.id, objectId: version.objectId,
                                                          suite: version.contentSuite, envelope: resealed, signing: .after(prior))
                    versions.append(["id": version.id, "contentKeyEnvelope": base64urlEncode(bytes: resealed), "signature": signature])
                }
                var shares: [[String: Any]] = []
                // Read again when it lists a share or link the ledger held doesn't (one made during this walk): left out, the server
                // would end it.
                let heldLedger = sharing?.ledger
                if (!entry.shares.isEmpty || !entry.links.isEmpty), heldLedger.map({ !entry.holdsAll($0) }) ?? true {
                    let settings = try await loadSettings()
                    sharing = (settings.contacts, settings.ledger)
                    // Still not in it: its maker (another device) may not have saved it yet, as the ledger goes after the grant. Left
                    // for a later page, and past the walk's rounds the change waits, as for any node it can't send.
                    // Not for ever: a maker stopped between the two never saves it, and nothing else records it, so ten minutes after this
                    // device first met it, it is left out as any grant the ledger doesn't hold, and the server ends it.
                    let strangers = entry.shares.filter { !settings.ledger.holdsShare(node: node.id, grantee: $0.granteeUserId) }.map(\.id)
                        + entry.links.filter { !settings.ledger.holdsLink($0.id, node: node.id) }.map(\.id)
                    if !strangers.isEmpty, !grantsLongUnknown(strangers) { continue }
                }
                for share in sharing.map({ entry.ledgerShares($0.ledger) }) ?? [] {
                    // Sealed only to the pinned keys: a grantee whose served keys moved on is left out until this person checks again.
                    guard let (pins, _) = sharing else { continue }
                    let sealing: SealTo
                    do {
                        guard let pin = pins[share.granteeUserId] ?? pins.first(where: { $0.key.lowercased() == share.granteeUserId.lowercased() })?.value
                        else { throw ContactError.unpinned }
                        // As this phone's guard allows (2.8): a changed account is left out until Continue or a check. Kept per
                        // person and served keys, so a later batch serving other keys for them is judged again, never sealed to the old.
                        let grantee = Contact(userId: share.granteeUserId, served: share.grantee, name: pin.name, email: pin.email)
                        if let known = granteeKeys[grantee.trustKey] { sealing = known } else {
                            sealing = try await trustGrantee(grantee, follow: false, sealUnsaved: true)
                            granteeKeys[grantee.trustKey] = sealing
                        }
                    } catch where Self.leavesOut(error) {
                        // Left out, the server revokes their share: only a verdict on the person may do that. Anything else (the
                        // guard couldn't be read or written, the pin moved meanwhile, no network) stops the rotation before this
                        // batch is sent, and it is tried again.
                        let reason = ErrorWords.say(error, otherwise: "Their keys couldn’t be checked.") ?? "Their keys couldn’t be checked."
                        leftOut[node.id, default: []].append(reason)
                        continue
                    }
                    let ctx = ShareContext(workspaceId: ws, nodeId: node.id, keyEpoch: target, granteeUserId: share.granteeUserId, granterUserId: session.userId)
                    let sealed = try shareSealTo(ctx: ctx, nodeKey: fresh, granter: own, grantee: sealing)
                    shares.append(["id": share.id, "shareEnvelope": base64urlEncode(bytes: sealed)])
                }
                var links: [[String: Any]] = []
                var unsealable: [String] = []
                // A link nothing here opens, while what is kept of its item hasn't been read: the item waits for that.
                var waits = false
                for link in sharing.map({ entry.ledgerLinks($0.ledger) }) ?? [] {
                    // A row that names an older derivation is ended; one that names none is tried, and its secret decides.
                    guard let sealedSecret = link.secretEnvelope, link.kdfVersion.map({ $0 == Int(linkKdfVersion()) }) ?? true else {
                        unsealable.append(link.id)
                        continue
                    }
                    let oldCtx = LinkContext(workspaceId: ws, nodeId: node.id, keyEpoch: node.keyEpoch, linkId: link.id)
                    let newCtx = LinkContext(workspaceId: ws, nodeId: node.id, keyEpoch: target, linkId: link.id)
                    // A secret that no longer opens (an older derivation, a damaged row) is a link to end, not a rotation to fail.
                    let envelope = (try? base64urlDecode(value: sealedSecret)) ?? Data()
                    var opened = opens.key.flatMap { try? linkSecretOpen(ctx: oldCtx, nodeKey: $0, envelope: envelope) }
                    if opened == nil { opened = try? looked?.keys.openLinkSecret(ctx: oldCtx, envelope: envelope) }
                    if opened == nil {
                        guard let kept = spares.of(node) else {
                            waits = true
                            break
                        }
                        opened = kept.first { try $0.openLinkSecret(ctx: oldCtx, envelope: envelope) }
                    }
                    guard let owned = opened else {
                        unsealable.append(link.id)
                        continue
                    }
                    // A password link sealed before the password key was kept cannot be re-sealed without the password.
                    if link.hasPassword && owned.fromPassword == nil { unsealable.append(link.id); continue }
                    let stretched = owned.fromPassword ?? Data(repeating: 0, count: 32)
                    links.append([
                        "id": link.id,
                        "linkEnvelope": base64urlEncode(bytes: try linkSeal(ctx: newCtx, nodeKey: fresh, secret: owned.secret, fromPassword: stretched)),
                        "secretEnvelope": base64urlEncode(bytes: try linkSecretSeal(ctx: newCtx, nodeKey: fresh, secret: owned.secret, token: owned.token, fromPassword: stretched)),
                    ])
                }
                if waits { continue }
                // A past key, or the key of an earlier version, that isn't found with what is here: as a link's secret.
                if let past = entry.past {
                    let sealer = OwnPast(workspaceId: ws, userId: session.userId, target: target, trusted: trusted, walker: own)
                    var ring = sealer.ring(of: entry, past, old: opens.key, fresh: fresh, kept: tried)
                    if !(ring.map { pastKeysWhole(ring: $0) } ?? false) {
                        guard let kept = spares.of(node) else { continue }
                        ring = sealer.ring(of: entry, past, old: opens.key, fresh: fresh, kept: tried + kept)
                    }
                    guard let ring else { continue }
                    rotated["ring"] = ring.wire
                }
                wire["keyEnvelope"] = base64urlEncode(bytes: envelope)
                if opens.hold { rotated["hold"] = true }
                if let before = opens.before { rotated["prevKeyEnvelope"] = base64urlEncode(bytes: before) }
                rotated.merge(["versions": versions, "shares": shares, "links": links, "unsealableLinks": unsealable]) { $1 }
                wire["rotated"] = rotated
                // From here the node's key is the fresh one; the old one stays reachable for its unrotated children.
                stage(node.id)
                previous[node.id] = opens.key.map { (node.keyEpoch, $0) }
                nodeKeys[ref(node.id)] = fresh
                epochs[node.id] = target
                sealedAfresh.insert(node.id)
                batch.append(wire)
            }
            if !batch.isEmpty {
                // Another identity since the turn began: nothing it sealed or judged goes out beside one the new keys sign.
                guard try await identityKeys().keyVersion == own.keyVersion else { unstage(staged.keys); return false }
                sending = true
                sent = true
                // Sent in parts by size, in order. Each part is settled as it lands, so a later part that stops undoes
                // only its own nodes: the server applies each node on its own.
                for part in try rotationParts(workspaceId: ws, nodes: batch, limit: rotationPartBytes) {
                    let ids = part.compactMap { $0["id"] as? String }
                    let results = try await api.rotateNodes(workspaceId: ws, nodeId: rootId, nodes: part)
                    look.answered(results, of: ready)
                    let kept = Set(results.filter { $0.status == "ok" || $0.status == "already" }.map(\.id))
                    applied += kept.count
                    outcome.rotated += kept.count
                    let shared = Set(part.compactMap { (($0["rotated"] as? [String: Any])?["shares"] as? [Any])?.isEmpty == false ? $0["id"] as? String : nil })
                    if results.contains(where: { $0.status == "stale" && shared.contains($0.id) }) { refused = true }
                    for result in results where result.status == "ok" {
                        for reason in leftOut[result.id] ?? [] where !outcome.skipped.contains(reason) { outcome.skipped.append(reason) }
                    }
                    // The top, under a key made here for the people the ledger still names: this change answers for every stop
                    // before it. Not one another device sealed, for people it read before. Told by the key made here, not by the one
                    // before it, which nobody has where the top's own opens for nobody.
                    if results.contains(where: { $0.id.lowercased() == rootId && $0.status == "ok" }), sealedAfresh.contains(where: { $0.lowercased() == rootId }) {
                        rotationsOwed.answer(standing, by: target)
                    }
                    // A node the server refused (or left out) keeps the key it holds there.
                    unstage(ids.filter { !kept.contains($0) })
                    // What the server applied is committed here at once, so a later batch that stops has only its own
                    // nodes to undo: their rows (still at the old epoch) are read again, and a re-keyed node's previous
                    // key is kept for the children the walk hasn't reached, past this run if it stops.
                    for id in ids where kept.contains(id) {
                        if let epoch = epochs[id], let prior = previous[id], prior.epoch != epoch {
                            rotatedKeys[ref(id)] = RotatedKey(root: rootId, epoch: epoch, previousEpoch: prior.epoch, previousKey: prior.key)
                        }
                        opened[ref(id)] = nil
                    }
                    for id in ids { staged[id] = nil }
                    if !kept.isEmpty { catalogueState = .idle }
                }
            }
            } catch {
                unstage(staged.keys)
                // A send whose answer never came may have landed: those nodes are read from the server again, under
                // whichever keys it holds, rather than trusted from what this vault opened before.
                // The catalogue answers from those rows too: it stops answering until a sync builds it again,
                // so a folder lists from the server instead of without them.
                if sending {
                    for id in staged.keys { opened[ref(id)] = nil }
                    catalogueState = .idle
                }
                throw error
            }
            progress(outcome.rotated)
            // An upgrade elsewhere keeps the signing key, so only a refused share tells of it: asked, and gone on with the new keys.
            if refused, try await servedIdentityKeys().keyVersion != own.keyVersion { return false }
            // What didn't open is looked at with everything kept for it, in no turn, and the work read again from its top. What opens but
            // for a page still to be read: the others have their keys, and the walk goes on from here once it is.
            if look.walk.wanted() || spares.wanted { return false }
            if !cursor.next(applied: applied, of: work) {
                guard try await setOwnItemAside(&look) else { throw try await updateFinishes(look) ? RotationError.outdated : .stuck }
                cursor = WorkCursor()
            }
            // What landed is committed, and the key before each is kept (`rotatedKeys`): others go, then the walk starts where it is.
            if applied > 0, !feedWaiting.isEmpty { return false }
        }
        // Envelopes changed in the subtree: those items are opened again from the server, under
        // their fresh keys. Everything else stays as it was, so lists outside it keep their rows.
        // The catalogue holds the old rows too; the next sync rebuilds it from the feed.
        // Every node is under the new keys now: no child is left wrapped under a previous one.
        // Those another device sealed meanwhile too, which no batch here named.
        for id in touched { opened[ref(id)] = nil }
        dropRows(under: rootId, in: ws)
        for (id, kept) in rotatedKeys.values(in: ws) where kept.root == rootId || touched.contains(id) { rotatedKeys[ref(id)] = nil }
        catalogueState = .idle
        finished(aside: look.ownAside)
        outcome.aside = look.ownAside
        return true
    }
}
