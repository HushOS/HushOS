import Foundation
import os
import HushOSCore

/* A share as received, with its root opened under the key the granter sealed to this identity. */
public struct ShareMount: Sendable, Identifiable {
    public let share: SharedWithMeView
    public let root: Opened?
    public let error: String?
    /* Set when the granter's key is what kept it shut: not checked yet, or changed since. */
    public var trust: GranterTrust? = nil
    /* A share from a family folder: the family, who made it, and whether their record checked out here. */
    public var family: FamilyShareFrom? = nil
    public var id: String { share.id }
    /* What was shared, whether or not it opens here. */
    public var place: NodeRef { NodeRef(workspaceId: share.workspaceId, nodeId: share.node.id) }
}

/* What is shared with this account, by when it was asked for: `number` counts every ask of this process, whichever session's. */
public struct ShareList: Sendable {
    public let number: Int
    public let mounts: [ShareMount]

    static let asked = OSAllocatedUnfairLock(initialState: 0)
}

extension Sequence<ShareMount> {
    /* Whether `item` is what someone shared, rather than in it: no folder of that share is above it here, to move it to. */
    public func shares(_ item: Opened) -> Bool { contains { $0.root?.ref == item.ref } }

    /*
     * The shared folder `item` is in: the nearest above it that is shared, where a move of it may stay. Never the item itself:
     * a file shared by itself is in no shared folder. `parent`: the folder a known folder is in.
     */
    public func folder(holding item: Opened, parent: (String) -> String?) -> String? {
        let tops = Set(compactMap { $0.root?.id })
        var cursor = item.node.parentId
        for _ in 0 ..< 256 {
            guard let id = cursor else { return nil }
            if tops.contains(id) { return id }
            cursor = parent(id)
        }
        return nil
    }
}

/*
 * Where a family share came from, as its recipient reads it (docs/family-sharing-design.md 5):
 * "From Maya in Lindqvist family", and Unverified only when the maker's record doesn't check out
 * under the maker's keys as this person trusts them. A key change seals the share again under a
 * manager's keys, so the record, not the sealer, says who shared it.
 */
public struct FamilyShareFrom: Sendable, Equatable {
    public let family: String
    public let sharer: String
    public let verified: Bool

    /* "From Maya in Lindqvist family": the sharer's first name. */
    public var line: String { "From \(sharer) in \(family)" }

    init(_ from: SharedWithMeView.FromFamily, verified: Bool) {
        family = from.name
        let name = from.sharedBy.map { $0.name.isEmpty ? $0.email : $0.name } ?? ""
        sharer = name.split(separator: " ").first.map(String.init) ?? "Someone"
        self.verified = verified
    }

    /*
     * The record checked as its recipient can (the web's familyRecordHolds): signed by the maker under `sharer`'s
     * keys (their pin, or one made on first sight), naming this item, this account and one of its identities' keys.
     * Anything that can't be checked is false.
     */
    static func holds(_ record: SignedShareRecord, sharerUserId: String, sharer: PinnedGranter, workspaceId: String, nodeId: String,
                      granteeUserId: String, identities: [IdentityKeys]) -> Bool {
        let keys = identities.compactMap { identity -> GranteeKeys? in
            guard let x25519 = try? base64urlDecode(value: identity.encryptionPublicKey),
                  let kem = identity.kemPublicKey.flatMap({ try? base64urlDecode(value: $0) }) else { return nil }
            return GranteeKeys(encryptionPublicKey: x25519, kemPublicKey: kem)
        }
        return sharer.keys.contains { signer in
            shareRecordCheckAsGrantee(record: record, sharerUserId: sharerUserId.lowercased(), sharer: signer.keys,
                                      workspaceId: workspaceId, nodeId: nodeId, granteeUserId: granteeUserId.lowercased(), granteeKeys: keys)
        }
    }
}

/*
 * Why a received share waits (docs/optional-verification.md 6.4), said calmly on its row: for the
 * person's Open (someone they removed, or whose signed succession this phone hasn't followed), for
 * Review (an account that changed), for Try again (the guard couldn't be read), for the granter
 * (someone who can't be added yet, or a share sealed with keys they since replaced).
 */
public enum GranterTrust: Error, LocalizedError, Sendable, Equatable {
    /* Open adds them back, or follows them: the words say which. */
    case waiting(String)
    /* "Maya’s account changed": Review. */
    case changed(AccountChange)
    /* Nothing the person can do here yet (they need to sign in once more, contacts are full). */
    case unverified(String)
    /* This phone's guard couldn't be read: never first use. */
    case unchecked
    /* Signed with keys the granter has since replaced: it waits for the granter to seal it again. */
    case reseal(name: String)

    public var errorDescription: String? {
        switch self {
        case .waiting(let words), .unverified(let words): return words
        case .changed(let change): return "\(change.firstName)’s account changed. Review to open this."
        case .unchecked: return GuardWords.unreadable
        case .reseal(let name): return "Ask \(name) to share it again."
        }
    }
}

/* The granter's keys a received share is opened with: vouched for by the pin, never by the server alone. */
public struct PinnedGranter: Sendable, Equatable {
    /*
     * What a share may be signed with: the pin's current keys (Ed25519, and the served ML-DSA key only because its digest is
     * the pin's), then the ones their own upgrade replaced, which that upgrade's link vouches for. Keys the granter replaced
     * for others open nothing.
     */
    public let keys: [GranterKeys]
    /* The pin followed a succession: a share that fails under the current key likely awaits the granter's re-seal. */
    public let replacedKeys: Bool
    public let name: String
}

/*
 * Opens a share envelope (suite 4 or 5) once both halves of its signature verify under the
 * granter's keys, checked before anything else, with each identity this account holds,
 * the current one first, since a share sealed before this account's own succession opens only
 * with the identity it was sealed to.
 */
public enum ShareOpener {
    public static func open(_ envelope: Data, ctx: ShareContext, granter: PinnedGranter, identities: [IdentityKeys]) throws -> Data {
        do {
            return try shareOpenWithAny(envelope: envelope, granters: granter.keys, identities: identities, ctx: ctx)
        } catch let refused as CoreError {
            // Signed, but not by the key the granter holds now, after they replaced theirs: it waits for their re-seal.
            if granter.replacedKeys, case .Sealed(_) = refused { throw GranterTrust.reseal(name: granter.name) }
            throw refused
        }
    }
}

extension Auth {
    /*
     * `call` for what is only asked on the way to something of the drive's: no answer is the drive's own (`DriveAPIError.transport`), and
     * the server's for now (throttled, a timeout, an outage) keeps its status, so whoever waits on it can wait on. Refusals of these
     * routes come with HushOS's words and not always with a code: one without them is from something in between, and no answer.
     */
    static func onTheWay(_ path: String, method: String = "GET", body: [String: Any]? = nil, as owner: SharedKeychain.Session? = nil) async throws -> [String: Any] {
        let reply: SessionReply
        do { reply = try await request(path, method: method, body: body, as: owner) } catch AuthError.message(AuthError.unreachable) { throw noAnswer }
        guard let refused = refusal(reply, whole: false, lost: StepWords.lostChange) else { return reply.body }
        guard [408, 429].contains(reply.status) || reply.status >= 500 else {
            guard reply.status == 401 || reply.body["message"] is String else { throw noAnswer }
            throw refused
        }
        throw DriveAPIError.server(reply.status, (refused as? AuthError)?.errorDescription ?? ErrorWords.generic)
    }

    static var noAnswer: DriveAPIError { .transport(AuthError.unreachable) }

    /* The identity envelope the server keeps for this account. A 200 without it (a Wi-Fi sign-in page's) isn't the server's answer. */
    public static func identity(as owner: SharedKeychain.Session? = nil) async throws -> IdentityEnvelope {
        let reply = try await onTheWay("/api/auth/identity", as: owner)
        guard let json = reply["identity"] as? [String: Any] else { throw noAnswer }
        return identityEnvelope(from: json)
    }
}

extension Vault {
    /*
     * Whether a received share may be mounted at all, before any key is opened: it must point
     * into another account's workspace, and its node must be in the workspace it names. A
     * share into this account's own drive would file a key the granter (or the server, if it
     * made one up) holds under one of this account's own folders.
     */
    static func checkReceived(_ share: SharedWithMeView, ownWorkspace: String) throws {
        guard share.workspaceId.lowercased() != ownWorkspace.lowercased() else {
            throw DriveAPIError.server(400, "This share points into your own drive and was refused.")
        }
        guard share.node.workspaceId.lowercased() == share.workspaceId.lowercased() else {
            throw DriveAPIError.server(400, "This share doesn’t match the folder it names and was refused.")
        }
        try share.node.checkEnvelopeSuite()
    }

    /*
     * What others shared with this account, each root opened with the identity
     * keys and adopted as a root of its own: everything below opens like any
     * other folder, in the granter's workspace.
     */
    public func mountShares() async throws -> [ShareMount] { try await listShares().mounts }

    /*
     * The shares, asked for now and taken in, in the order they were asked for. One that a later one overtook, on its way or
     * while its people are looked up, puts none of its rows or keys here from then on: whoever asked for it gets the later list,
     * which says more than it asked. The later one waits for nothing of it but its turn at the contact guard (withGuardTurn).
     */
    public func listShares() async throws -> ShareList {
        let number = ShareList.asked.withLock { $0 += 1; return $0 }
        let shares = try await api.sharedWithMe()
        if (sharesTaken?.number ?? 0) < number { sharesTaken = (number, Task { try await takeIn(shares, as: number) }) }
        while let taken = sharesTaken {
            let list = await taken.list.result
            if sharesTaken?.number == taken.number { return ShareList(number: taken.number, mounts: try list.get()) }
        }
        // Let go of with the session.
        try standing()
        throw CancellationError()
    }

    /* A list being taken in stops where a later one is here: what it would put in this vault is older. */
    private func stillNewest(_ number: Int) throws {
        if let taken = sharesTaken?.number, taken > number { throw CancellationError() }
    }

    private func takeIn(_ shares: [SharedWithMeView], as number: Int) async throws -> [ShareMount] {
        try stillNewest(number)
        // Two on one item: the viewer's, as the server has it.
        shareRoles = shares.reduce(into: [:]) { roles, share in
            if roles[share.workspaceId.lowercased()]?[share.node.id] != "viewer" { roles[share.workspaceId.lowercased(), default: [:]][share.node.id] = share.role }
        }
        if shares.isEmpty { return [] }
        let own = try await loadWorkspace().workspaceId
        var identities = try await allIdentities()
        // This account's keys as the server has them now, once a share didn't open.
        var renewed: Result<[IdentityKeys], any Error>?
        // The settings read once for the whole list, and one verdict per granter and keys (MountPass).
        let pass = MountPass()
        var mounts: [ShareMount] = []
        for share in shares {
            try stillNewest(number)
            do {
                try Self.checkReceived(share, ownWorkspace: own)
                // Never into a family folder: its items open only through its area ledger (admitShare), checked again below.
                try admitShare(share)
                let granter: PinnedGranter
                do {
                    granter = try await trustGranter(share.granter, explicit: false, pass: pass)
                } catch GuardError.unreadable {
                    throw GranterTrust.unchecked
                }
                try stillNewest(number)
                let root: Opened
                do { root = try openReceived(share, granter: granter, identities: identities) } catch {
                    // Sealed to keys another device gave this account since? Asked once a listing, and once for each envelope that doesn't open.
                    let end = String(share.shareEnvelope.suffix(64))
                    guard !sharesShut.contains(end) else { throw error }
                    if renewed == nil { renewed = await renewedIdentities() }
                    let now: [IdentityKeys]
                    do { now = try renewed!.get() } catch let ended { throw endsSession(ended) ? ended : error }
                    // A later listing asks for itself.
                    try stillNewest(number)
                    do {
                        guard now[0].keyVersion != identities[0].keyVersion else { throw error }
                        identities = now
                        root = try openReceived(share, granter: granter, identities: identities)
                    } catch {
                        sharesShut.insert(end)
                        throw error
                    }
                }
                var mount = ShareMount(share: share, root: root, error: nil)
                if let from = share.family {
                    var verified = false
                    if let maker = from.sharedBy, let sharer = try? await trustGranter(maker, explicit: false, pass: pass) {
                        verified = FamilyShareFrom.holds(from.record.signed, sharerUserId: maker.id, sharer: sharer, workspaceId: share.workspaceId,
                                                         nodeId: share.node.id, granteeUserId: session.userId, identities: identities)
                    }
                    mount.family = FamilyShareFrom(from, verified: verified)
                }
                mounts.append(mount)
            } catch {
                // Signed out meanwhile: nothing more is opened, and it says nothing of this share.
                if endsSession(error) { throw error }
                try stillNewest(number)
                mounts.append(ShareMount(share: share, root: nil, error: ErrorWords.say(error, otherwise: "This couldn’t be opened. Try again.") ?? "This couldn’t be opened. Try again.", trust: error as? GranterTrust))
            }
        }
        return mounts
    }

    private func renewedIdentities() async -> Result<[IdentityKeys], any Error> {
        do {
            _ = try await servedIdentityKeys()
            return .success(try await allIdentities())
        } catch { return .failure(error) }
    }

    /*
     * A share's root opened under its granter's checked keys, and adopted as a root of its own. While a key change of
     * it runs, the share carries the key before too: kept beside the current one (the web's rememberPrevNodeKey), since
     * what the change hasn't reached yet is still wrapped under it. Nothing is awaited here, so what `admitShare` finds
     * still holds when the row is kept.
     */
    func openReceived(_ share: SharedWithMeView, granter: PinnedGranter, identities: [IdentityKeys]) throws -> Opened {
        // As the server sends them: one below zero is no epoch, and converting it would stop the app.
        guard let epoch = UInt64(exactly: share.keyEpoch) else { throw ContactError.message("This share couldn’t be opened.") }
        func open(_ envelope: String, epoch: UInt64) throws -> Data {
            let ctx = ShareContext(workspaceId: share.workspaceId, nodeId: share.node.id, keyEpoch: epoch,
                                   granteeUserId: session.userId, granterUserId: share.granter.id)
            return try ShareOpener.open(try base64urlDecode(value: envelope), ctx: ctx, granter: granter, identities: identities)
        }
        var previous: (epoch: UInt64, key: Data)?
        if let envelope = share.prevShareEnvelope, let epoch = share.prevKeyEpoch.flatMap({ UInt64(exactly: $0) }), let key = try? open(envelope, epoch: epoch) {
            previous = (epoch, key)
        }
        let key: Data
        do {
            key = try open(share.shareEnvelope, epoch: epoch)
        } catch let first {
            // Mid-rotation the previous envelope is the one sealed to this identity.
            guard let previous else { throw first }
            key = previous.key
        }
        let metadata = try metadataOpen(
            ctx: MetadataContext(workspaceId: share.node.workspaceId, nodeId: share.node.id, metadataVersion: share.node.metadataVersion),
            nodeKey: key, envelope: try base64urlDecode(value: share.node.metadataEnvelope)
        )
        // Checked again where it is kept, with nothing awaited between: a family's proof, a forget or a barrier that landed
        // while the granter was judged gets nothing of the share; and a share's row is never answered as the ledger's.
        try admitShare(share)
        let root = try adopt(share.node, nodeKey: key, metadata: metadata, in: share.workspaceId, fromShare: true)
        // Only beside the current key; gone once the share no longer carries one (the key change finished).
        rotatedKeys[share.node.ref] = previous.flatMap { kept in
            kept.key == key ? nil : RotatedKey(root: share.node.id, epoch: epoch, previousEpoch: kept.epoch, previousKey: kept.key)
        }
        return root
    }

    /*
     * Open on a row that waits (6.4): the person's own act, so someone removed is added back (the
     * removal forgotten) and a signed succession is followed; then everything they shared opens on
     * the next listing. A change met on the way throws `GranterTrust.changed`.
     */
    public func openWaiting(_ granter: SharedWithMeView.Granter) async throws {
        do {
            _ = try await trustGranter(granter, explicit: true)
        } catch GuardError.unreadable {
            throw GranterTrust.unchecked
        }
    }
}
