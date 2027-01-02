import Foundation
import HushOSCore

/*
 * The vault's side of families (docs/groups-mobile-plan.md, iOS 1 and 2): the area ledger opened
 * for this account, the settings' family pins handed to it, family folder nodes opened through
 * it, and the writes a family folder takes (new folders, uploads, renames, moves within it,
 * copies within it, trash) made only with keys the ledger hands out under its write rules.
 * Reports, and this account's own path for a kept file, stay refused there (a family's: FamilyKeeps).
 */

extension NodeView {
    /* Whether `key` is the one this row's records are sealed under, so the key its `keyEpoch` names: it opens the name record. */
    func opens(under key: Data) -> Bool {
        guard let envelope = try? base64urlDecode(value: metadataEnvelope) else { return false }
        return (try? metadataOpen(ctx: MetadataContext(workspaceId: workspaceId, nodeId: id, metadataVersion: metadataVersion), nodeKey: key, envelope: envelope)) != nil
    }

    /* The node's key envelopes as the area ledger takes them: a root's parent is its workspace. */
    func servedKey() throws -> ServedNodeKey {
        ServedNodeKey(
            nodeId: id, parentId: parentId ?? workspaceId, parentKeyEpoch: parentKeyEpoch, keyEpoch: keyEpoch,
            keyEnvelope: try base64urlDecode(value: keyEnvelope),
            prevKeyEnvelope: try prevKeyEnvelope.map { try base64urlDecode(value: $0) },
            prevKeyEpoch: prevKeyEpoch, prevParentKeyEpoch: prevParentKeyEpoch
        )
    }
}

public enum FamilyWriteError: Error, LocalizedError, Equatable {
    /* Something family folders don't offer, or not this way: reports, this account's own path for a kept file. */
    case unavailable
    /* Named a family folder this session, but its family isn't open in the ledger now. */
    case notOpen
    public var errorDescription: String? {
        switch self {
        case .unavailable: FamilyWords.unavailable
        case .notOpen: FamilyWords.openAgain
        }
    }
}

/*
 * An upload the server completed: landed, never failed, aborted or sent again, whatever went
 * wrong after the completion. Either its row doesn't open in this process (a background launch),
 * or, for a new version, the name record re-signed with the new size was refused after the
 * version went live (`published`, what to repair it against: `Vault.repairLanded`).
 */
public struct UploadLanded: Error, LocalizedError {
    public let published: Vault.Published?
    /* The node the completion named, with the record it was sealed with: what a caller that must answer now (a save) keeps. */
    public let landed: Opened?
    public init(published: Vault.Published? = nil, landed: Opened? = nil) {
        self.published = published
        self.landed = landed
    }
    public var errorDescription: String? { "Uploaded. The list may show its old size for a while." }
}

/*
 * What a family folder's write needs from the family's sync (FamilySync, which holds the members
 * route 6 served): the form a record is signed again with, as the member list judges it (the
 * core's `copy_form`), and the family checked again while an upload waits out a key change.
 */
public protocol FamilyJudge: AnyObject, Sendable {
    func prior(of record: ServedRecord, in workspaceId: String) async throws -> Integrity
    /* The same of a name that goes back within a key change or after one, which no record holds up (the core's `key_change_prior`). */
    func keyChangePrior(of record: ServedRecord, in workspaceId: String) async throws -> Integrity
    func recheck(_ workspaceId: String) async
    /* Whether the family's committed member list lets this account share from its folder `workspaceId` (its Sharing setting). */
    func mayShare(in workspaceId: String) async -> Bool
    /* The same, the family checked again first; thrown when that gets no answer. */
    func mayShareNow(in workspaceId: String) async throws -> Bool
    /* Whether that member list says this account manages the family of its folder `workspaceId`; nil when none is accepted here. */
    func manages(in workspaceId: String) async -> Bool?
    /* What a comparison of what key changes replaced in the folder goes by (Vault+Replaced). */
    func replacedGround(in workspaceId: String) async throws -> ReplacedGround
}

/*
 * An upload that met a key change not finished yet, into a family folder (docs/groups-design.md
 * 2.10): the ledger's KEY_CHANGE_PENDING (the folder or the file is reached only through a key the
 * change replaces), the server's 409 `rotating`, or its 409 `stale` once the upload has waited (a
 * walk that reached the folder between the look and the begin); or into this person's own drive,
 * the server's 409 `rotating` while a key change there (another device's walk, or this one's)
 * hasn't reached the folder or the file, then `stale` as in a family. The same wait in every case, as
 * the web's upload queue waits (packages/drive/src/transfers.ts): looked up again every few
 * seconds and sealed afresh, never failed, until half an hour has passed.
 */
public enum KeyChangeWait {
    /* What a waiting upload's row says (the web's FINISHING_KEY_CHANGE). */
    public static let finishing = "Finishing a key change…"
    public static let gaveUp = "This folder is being updated, so this wasn’t uploaded. Retry later."
    /* The same, in this person's own drive. */
    public static let gaveUpOwn = "The folder’s key change hasn’t finished, so this file wasn’t uploaded. Retry later."
    /* A replacement whose file someone gave a newer version meanwhile, whether or not it waited. */
    public static let versionMoved = "This file changed before it was uploaded. Upload it again to replace the newer version."
    public static let pause: TimeInterval = 5
    public static let giveUp: TimeInterval = 30 * 60

    /* The pause before look `attempt` (from 1): 5 s, doubling to a minute, so a long walk isn't asked about every few seconds by every upload. */
    public static func delay(_ attempt: Int) -> TimeInterval { min(60, pause * pow(2, Double(max(0, attempt - 1)))) }

    /*
     * Whether `error` is the wait rather than a failure. The ledger's "older workspace key" is the folder's top served under
     * a key version this device hasn't accepted the member list for yet (a removal re-keys it with the roster): checked
     * again and looked up again within the same deadline, as the web's first begin meets `rotating` and syncs in its pause.
     */
    public static func meets(_ error: Error, waited: Bool) -> Bool {
        if let core = error as? CoreError { return [FamilyWords.keyChangePending, FamilyWords.olderWorkspaceKey, FamilyWords.olderFolderKey].contains(FamilyWords.message(of: core)) }
        if case DriveAPIError.rotating = error { return true }
        if case DriveAPIError.stale = error { return waited }
        return false
    }

    /* When an upload began waiting, as the closures of its wait tell it: the first word stands. */
    final class Began: @unchecked Sendable {
        private let lock = NSLock()
        private var date: Date?
        init(_ date: Date?) { self.date = date }
        func set(_ value: Date) { lock.withLock { if date == nil { date = value } } }
        var value: Date? { lock.withLock { date } }
    }

    /* How an upload waits: when it began waiting (the queue keeps it across launches), the pause between looks, and who is told. */
    public struct Policy: Sendable {
        public var since: Date?
        public var pause: @Sendable (Int) async throws -> Void
        public var waiting: @Sendable (Date) -> Void
        public var now: @Sendable () -> Date
        public init(since: Date? = nil, pause: @escaping @Sendable (Int) async throws -> Void = { try await Task.sleep(for: .seconds(KeyChangeWait.delay($0))) },
                    waiting: @escaping @Sendable (Date) -> Void = { _ in }, now: @escaping @Sendable () -> Date = { Date() }) {
            self.since = since
            self.pause = pause
            self.waiting = waiting
            self.now = now
        }
    }
}
extension Vault {
    /*
     * The ledger opened for this account: its user id and current signing key, and the root the
     * device store's key comes from; then the account's own workspace, so a family whose member
     * list names it can never lock the drive. Called before every family sync: the same account
     * keeps what the ledger holds, another clears it.
     */
    func prepareLedger() async throws {
        let keys = try await identityKeys()
        try areaLedger.openAccount(userId: session.userId, signingPublicKey: try base64urlDecode(value: keys.signingPublicKey), accountKey: try unlockAccount())
        let view = try await loadWorkspace()
        if let key = workspaceKeyData() {
            try areaLedger.openPersonalWorkspace(workspaceId: view.workspaceId, version: view.grant?.workspaceKeyVersion ?? 1, workspaceKey: key)
        }
    }

    /*
     * The settings document handed to the ledger as the server served it: the ledger opens the
     * settings key under the account root it holds and the document under that key, and takes the
     * family pins (its marks) and contact pins (the only ones a roster call or join code reads)
     * from what it opened itself, as the web worker does (Core 6). None stored is "no settings";
     * a version 1 row (served as none at a later sequence) is legacy settings, which open nowhere.
     * The ledger refuses none or legacy after settings that opened.
     */
    func useForFamilies(_ settings: Settings) throws {
        if settings.version == 0 {
            try areaLedger.useSettingsEnvelope(userId: session.userId, keyEnvelope: nil, settingsEnvelope: nil)
        } else if let served = settings.served {
            try areaLedger.useSettingsEnvelope(userId: session.userId, keyEnvelope: settings.keyEnvelope, settingsEnvelope: served)
        } else {
            try areaLedger.legacySettings(userId: session.userId)
        }
    }

    /*
     * The settings read afresh, their family pins handed to the ledger as marks (refused here, not
     * ignored, when they roll back), and this family's pin: nil when there is none, refused when
     * one is there and doesn't read. Every family act reads them so before it sends anything.
     * `look`: a sync's own acceptance and settle, which one read serves (`settingsToLook`); a save
     * that lost to another device drops that copy, so the acceptance that follows reads afresh.
     */
    func familyPin(_ groupId: String, look: Bool = false) async throws -> GroupPin? {
        let settings = look ? try await settingsToLook() : try await loadSettings()
        try useForFamilies(settings)
        return try settings.groupPin(groupId)
    }

    /*
     * Compare and set: `pin` saved as the family's mark only while the stored one is still
     * `expected` (read again inside the save, which another device's write makes read again).
     * False when it changed meanwhile, and nothing was saved. The first-use marker and the
     * `before` records go in the same save, derived again from what each attempt read, with a
     * record of what vouched for this acceptance (`checked`) (docs/optional-verification.md 7.2).
     */
    func saveGroupPin(_ groupId: String, over expected: GroupPin?, _ pin: GroupPin, checked: FamilyChecked?, now: String) async throws -> Bool {
        struct Moved: Error {}
        do {
            try await updateSettings { settings in
                guard try settings.groupPin(groupId) == expected else { throw Moved() }
                settings.markFamilyChecks(now: now, acceptance: (groupId, checked))
                settings.setGroupPin(groupId, pin)
            }
            return true
        } catch is Moved {
            return false
        }
    }

    /* This account's identities as acceptance checks its own entries: those with post-quantum keys. */
    func ownIdentities() async throws -> OwnIdentities {
        let all = try await allIdentities()
        return OwnIdentities(userId: session.userId, identities: all.compactMap { keys in
            guard let mlDsa = keys.mlDsaPublicKey, let kem = keys.kemPublicKey else { return nil }
            return ServedKeys(keyVersion: keys.keyVersion, encryptionPublicKey: keys.encryptionPublicKey,
                              signingPublicKey: keys.signingPublicKey, mlDsaPublicKey: mlDsa, kemPublicKey: kem)
        })
    }

    /*
     * The keys this account signs with for a family (its id, or one of its folders'): those in use, but for the time between
     * this account's upgrade and the member list that names its new ones, when only the ones it replaced count there (the
     * core says which).
     */
    func listedKeys(_ family: String) async throws -> IdentityKeys {
        guard let listed = areaLedger.listedKeyVersion(me: try await ownIdentities(), family: family),
              let keys = try await allIdentities().first(where: { $0.keyVersion == listed }) else { return try await identityKeys() }
        return keys
    }

    /* The same as the server serves them, for the calls the ledger opens them in. */
    func listedIdentity(_ family: String) async throws -> IdentityEnvelope {
        guard let listed = areaLedger.listedKeyVersion(me: try await ownIdentities(), family: family) else { return try await currentIdentityEnvelope() }
        return try await identityEnvelope(atKeyVersion: listed)
    }

    /*
     * This account's identity envelope at `version`, for the ledger to open under the account
     * root (a grant is opened there, never here): the one in use, or an earlier one as the server
     * serves the history (the ledger's open proves it is this account's own).
     */
    func identityEnvelope(atKeyVersion version: UInt64) async throws -> IdentityEnvelope {
        _ = try await identityKeys()
        if let current = identityEnvelope, current.keyVersion == version { return current }
        if let earlier = try await Auth.identityHistory(as: session).first(where: { $0.keyVersion == version }) { return earlier }
        throw DriveAPIError.server(400, "This folder was shared with keys you no longer have.")
    }

    /* The account key's version, as the personal workspace's grant names it: what a self-grant names. */
    func accountKeyVersion() async throws -> UInt64 {
        guard let version = try await loadWorkspace().grant?.keyVersion else { throw DriveAPIError.server(404, "No workspace grant") }
        return version
    }

    /*
     * Held for the write barrier on a roster's word alone (an acceptance whose guard may not store):
     * writes into them wait for the guard (sendingIntoFamily). Never this account's own drive, never
     * over a folder already known as another family's, and never a family folder for how a node
     * opens or writes, nor this family's to clear: only route 25 and the id check prove that
     * (noteFamilyWorkspaces). A received share a member list names stays a share.
     */
    func holdAsFamilyWorkspaces(_ ids: [String], of groupId: String) async {
        _ = try? await loadWorkspace()
        let own = workspace?.workspaceId.lowercased()
        // Held for every family that named it: a first member list's word never keeps another family's barrier off it.
        for id in ids.map({ $0.lowercased() }) where id != own { heldAreaGroups[id, default: []].insert(groupId.lowercased()) }
    }

    /* Held by a family whose guard is still owed: the barrier is up over it. Never past the guard's store, never ownership. */
    func heldUnderOwedGuard(_ workspaceId: String) -> Bool {
        heldAreaGroups[workspaceId.lowercased()]?.contains { familyGuardOwed.contains($0) } == true
    }

    /* Whether a folder may be let go of with `groupId`: never this account's own drive, never one known as another family's. */
    func mayForget(_ workspaceId: String, with groupId: String) async -> Bool {
        _ = try? await loadWorkspace()
        let id = workspaceId.lowercased()
        guard id != workspace?.workspaceId.lowercased() else { return false }
        return familyAreaGroup[id].map { $0 == groupId.lowercased() } ?? true
    }

    /* Route 25 named these as family folders of `groupId`: never opened under a key from the personal path. */
    func noteFamilyWorkspaces(_ ids: [String], of groupId: String) {
        let own = workspace?.workspaceId.lowercased()
        let family = ids.map { $0.lowercased() }.filter { $0 != own }
        // Newly proven a family folder: whatever this phone held of it came some other way (a share mount), never through
        // the family's ledger, and goes with its keys and its place in the parent index.
        let newly = family.filter { !familyWorkspaces.contains($0) }
        if !newly.isEmpty {
            let gone = forgetWorkspaces(newly, lettingGo: false)
            // A zip a share opened from one holds that share's content key: closed now, its downloads with it, and so
            // is one opened from a copy kept of it (found by its node when its record predates the workspace's).
            ArchiveSessions.proveFamilies(newly, nodes: gone, session: copySession)
        }
        familyWorkspaces.formUnion(family)
        for id in family { familyAreaGroup[id] = groupId.lowercased() }
    }

    /*
     * A family folder's top level, listed through the ledger afresh (not from what this process
     * opened before): the ledger decides from it whether the folder's root is the committed one.
     */
    func openListed(_ node: NodeView) throws -> Opened {
        // Through the ledger only: a node of any workspace not known as a family folder is refused before any cache is touched.
        guard isFamilyWorkspace(node.workspaceId) else { throw FamilyFailure(message: "Couldn’t check this folder’s keys") }
        // A newer row of it already held stays: an older listing never replaces it (open keeps the newer one too).
        if let held = opened[node.ref], node.isOlder(than: held.node) { return held }
        opened[node.ref] = nil
        nodeKeys[node.ref] = nil
        // For a family's check, which may run inside a write and may be the one that opens the folder again: not judged by it.
        let item = try WriteIntent.$entry.withValue(nil) { try open(node) }
        if let parent = node.parentId { rememberParent(node.id, parent: parent) }
        return item
    }

    /* Everything opened in these family folders, forgotten: a family wiped or shown differently. */
    /*
     * Everything opened in these family folders, forgotten (the web's deleteMirrors): keys,
     * opened rows, and their ids in the node-to-parent index on disk. Returns the node ids, for
     * the screens to drop what they drew and decrypted. `rows`: the sealed rows in the mirror go
     * too; false for a family only refused, whose rows wait there for a check to accept it.
     */
    @discardableResult
    func forgetWorkspaces(_ ids: [String], lettingGo: Bool = true, rows: Bool = true) -> Set<String> {
        var gone: Set<String> = []
        // Every folder the family names (the device record's too, not only those this session opened), never this
        // account's own drive, whatever a member list names. On this actor nothing runs between the clearing and an
        // open, which asks the core for the key as it runs: one that resumes after a fork or removal is refused there.
        let own = workspace?.workspaceId.lowercased()
        var workspaces: Set<String> = []
        for id in ids.map({ $0.lowercased() }) where id != own {
            // Let go of by this session (its family refused, forked or wiped): no share refills it (admitShare).
            if lettingGo {
                letGoWorkspaces.insert(id)
                letGoCounts[id, default: 0] += 1
            }
            workspaces.insert(id)
            for nodeId in nodeKeys.values(in: id).keys { nodeKeys[NodeRef(workspaceId: id, nodeId: nodeId)] = nil; gone.insert(nodeId) }
            for nodeId in opened.values(in: id).keys { opened[NodeRef(workspaceId: id, nodeId: nodeId)] = nil; gone.insert(nodeId) }
            // Its index for search and Recent goes with it: nothing found there is answered once its family isn't open.
            areaIndexes[id] = nil
            ledgerOpened = ledgerOpened.filter { $0.workspaceId != id }
        }
        // Their plaintext elsewhere too: what was kept on this phone from them as a share's (Offline), and the copies opened from
        // their items outside a family's folder (a share's, before its folder was proven a family's). The screens drop the rows.
        // What was kept as the family's own stays through a refusal or a proof, and goes with the family (`forgetKept`).
        // Only while this vault's session stands: what is there once it ended may be the next session's.
        let kept = copySession.whileOpen { Offline.forgetWorkspaces(workspaces, ids: Set(gone.map { $0.lowercased() })) } ?? []
        TemporaryCopies.forgetShareWorkspaces(workspaces, session: copySession)
        // The sealed thumbnails kept of them, in one step with their forget generation: one still on its way is refused
        // where it would be kept (`ThumbnailStore.keep`). Not at a proof, where the folder stays and its pictures are its own.
        if lettingGo {
            let went = copySession.whileOpen { TemporaryCopies.letGo(workspaces); return letGoRows(workspaces, rows: rows) }
            switch (went, rows) {
            case (true?, true): rowsOwed.subtract(workspaces)
            case (false?, true): rowsOwed.formUnion(workspaces)
            case (false?, false): refusalsOwed.formUnion(workspaces)
            default: break
            }
        }
        evictedRows.formUnion(gone.union(kept))
        forgetParents(gone)
        // A zip open from any of it (a family's file, a share's, a copy kept here, found by its node when its record
        // predates its workspace's) closes now: a let-go here, the proof's own call otherwise (noteFamilyWorkspaces).
        if lettingGo { ArchiveSessions.closeFamily(Array(workspaces), nodes: gone.union(kept), session: copySession) }
        return gone.union(kept)
    }

    /*
     * Whether every mirror let go of them. One on the disk that didn't open as this vault was made isn't an empty one: what an
     * earlier launch kept is still in it, so it is opened for this, and nothing is gone while it can't be.
     */
    private func letGoRows(_ workspaces: Set<String>, rows: Bool) -> Bool {
        var gone = [mirror, areaMemory].compactMap(\.self).reduce(true) { $1.letGo(of: workspaces, rows: rows) && $0 }
        if mirror == nil, let mirrorOnDisk { gone = mirrorOnDisk()?.letGo(of: workspaces, rows: rows) == true && gone }
        guard gone else { return false }
        refusalsOwed.subtract(workspaces)
        // Our own let-go is no other process's: what a check began with moves by it too.
        for workspace in workspaces {
            for group in checksBegun.keys { checksBegun[group]?[workspace, default: 0] += 1 }
            for group in familyChecks.keys { familyChecks[group]?.letGoes[workspace, default: 0] += 1 }
        }
        return true
    }

    /*
     * Whether the mirror knows of every refusal of these family folders, trying again the ones it wouldn't take: until it does, the
     * copy keeps its mark, and what another process asked for before the refusal may still be kept. No sealed row goes by it.
     */
    func refusalsKept(_ ids: some Collection<String>) -> Bool {
        let owed = refusalsOwed.intersection(ids)
        guard !owed.isEmpty else { return true }
        return copySession.whileOpen { letGoRows(owed, rows: false) } == true
    }

    /*
     * Whether no sealed row of these family folders is left in the mirror by a let-go that failed there, which is tried once
     * more. Asked before the record that names them goes: without it nothing would find those rows again.
     */
    func rowsGone(_ ids: some Collection<String>) -> Bool {
        let owed = rowsOwed.intersection(ids.map { $0.lowercased() })
        guard !owed.isEmpty else { return true }
        // An ended session deletes nothing: what is there now may be the next one's.
        guard copySession.whileOpen({ letGoRows(owed, rows: true) }) != false else { return false }
        rowsOwed.subtract(owed)
        return true
    }

    /* Whether a workspace is a family folder (as far as this session knows). */
    public func isFamilyWorkspace(_ workspaceId: String) -> Bool {
        // Proven only (route 25 and the folder id derived under the family, noteFamilyWorkspaces): the ledger also names
        // as areas the workspaces a committed member list merely lists, a received share's among them, which stay shares.
        familyWorkspaces.contains(workspaceId.lowercased())
    }

    /* The family a folder was proven to be of. */
    func familyGroup(of workspaceId: String) -> String? { familyAreaGroup[workspaceId.lowercased()] }

    /*
     * A share or link from a family folder, refused before anything is looked up or sent unless the family's setting
     * allows this account (the core signs no record otherwise, and the server refuses one without it).
     */
    func requireFamilySharing(_ workspaceId: String) async throws {
        guard let judge = familyJudge, await judge.mayShare(in: workspaceId) else { throw DriveAPIError.server(409, familySharingRefused) }
    }

    /*
     * The same, as the family stands now: before a photo is cleaned and again once Replace and delete is confirmed, since
     * what this phone last accepted may be older than a manager's change. Not known is no permission to delete anything.
     */
    public func requireMayShareNow(_ item: Opened) async throws {
        let workspaceId = item.node.workspaceId
        guard isFamilyWorkspace(workspaceId) else { return try refuseFamilyWrite(workspaceId) }
        guard let judge = familyJudge, try await judge.mayShareNow(in: workspaceId) else { throw DriveAPIError.server(409, familySharingRefused) }
    }

    /*
     * The same, handing back `item` as it is to be shared: the check may bring a key another member gave the folder, under
     * which it opens only from a listing of now. Held to the name and contents that were shown.
     */
    public func openedToShareNow(_ item: Opened) async throws -> Opened {
        try await requireMayShareNow(item)
        guard isFamilyWorkspace(item.node.workspaceId) else { return item }
        do { _ = try await writableKey(of: item) } catch {
            guard let now = try await listedNow(item), now.name == item.name, now.node.currentVersion?.id == item.node.currentVersion?.id else { throw error }
            // Asked again: a manager may have turned sharing off since the first check, and a key change under way may not have reached it yet.
            try await requireMayShareNow(now)
            _ = try await writableKey(of: now)
            return now
        }
        return item
    }

    /* What family folders don't offer (reports), or not through this account's own path (a kept file): refused before anything is sent. */
    func refuseFamilyWrite(_ workspaceId: String) throws {
        if isFamilyWorkspace(workspaceId) { throw FamilyWriteError.unavailable }
        WriteIntent.record(workspaceId, family: false)
    }

    /*
     * Whether a write lands in a family folder, and if so whether it may be written now: the
     * ledger's `require_writable` (not checked against a committed chain, keys changed, no root
     * seen at the write version: refused with the core's sentence). A folder route 25 named this
     * session that the ledger doesn't hold (its family forgotten since) takes nothing until the
     * family is opened again; it never falls back to the personal key path.
     */
    func familyTarget(_ workspaceId: String) async throws -> Bool {
        try await guardsStored(workspaceId)
        return try familyTargetNow(workspaceId)
    }

    /* The same with nothing awaited, for what already waited (`guardsStored`). */
    private func familyTargetNow(_ workspaceId: String) throws -> Bool {
        guard isFamilyWorkspace(workspaceId) else {
            WriteIntent.record(workspaceId, family: false)
            return false
        }
        guard areaLedger.isArea(workspaceId: workspaceId) else { throw FamilyWriteError.notOpen }
        try requireGuardKeptNow(workspaceId)
        try areaLedger.requireWritable(workspaceId: workspaceId)
        WriteIntent.record(workspaceId, family: true)
        WriteIntent.entry?.began(workspaceId, as: folderStanding(workspaceId))
        return true
    }

    /*
     * How often a family's folder was let go of: by this vault, and by any process as the mirror counts it. Both, since the
     * mirror may not have taken this one's yet (`refusalsOwed`). Where the phone has a place for the mirror only that file is
     * asked, never one held in memory for want of it.
     */
    private func folderStanding(_ workspaceId: String) -> FolderStanding {
        let shared = mirrorOnDisk == nil ? areaMirror() : diskMirror()
        return FolderStanding(here: letGoCounts[workspaceId.lowercased(), default: 0], anywhere: shared?.letGoes(of: workspaceId.lowercased()))
    }

    /*
     * Whether the family's folder a write is for still stands as it did when the write began: not let go of since (a removal,
     * a fork, a refusal, the family no longer listing it), here or in another process; not when the shared count couldn't be
     * read at either look, since nothing says so then. Asked right before its answer is opened or kept, with nothing awaited in
     * between. A read has nothing it began with. The Android vault's `requireWriteStands`.
     */
    func writeStands(_ workspaceId: String) -> Bool {
        guard let began = WriteIntent.entry?.standing(workspaceId) else { return true }
        return began.anywhere != nil && began == folderStanding(workspaceId)
    }

    func requireWriteStands(_ workspaceId: String) throws {
        if !writeStands(workspaceId) { throw FamilyWriteError.notOpen }
    }

    /*
     * A family folder's row opened by the folder's ledger, which holds its key from then on. Every way into the ledger is this
     * one: a write's answer (a file taken in, an upload's end, a repair) puts nothing into the ledger of a folder let go of since
     * the write began, though that ledger may hold the folder's keys still (the family no longer lists it). `afreshFor`: the item a
     * repair is for. What the ledger holds of it may be another key of the same epoch, and makes way for this row's: never
     * another item's, whatever the row names. Asked first here too: a late answer takes no key from a folder opened again since.
     */
    func openByLedger(_ node: NodeView, afreshFor item: NodeRef? = nil) throws -> Data {
        if let item { try node.checkWritten(for: item) }
        try requireWriteStands(node.workspaceId)
        let served = try node.servedKey()
        if item != nil, !areaLedger.holdsKeyOf(workspaceId: node.workspaceId, node: served) { areaLedger.forgetNodeKey(workspaceId: node.workspaceId, nodeId: node.id) }
        return try areaLedger.openListedNode(workspaceId: node.workspaceId, node: served)
    }

    /*
     * The last check every write passes, right before it is sent (DriveAPI.perform): never into a
     * workspace a family whose guard is owed holds, and into a family folder only a write that decided
     * at its entry to write as the family's (familyTarget, under the ledger's keys), still writable
     * now. A write begun on a share's or this account's path (sealed under their keys) into a folder
     * proven a family's since is refused, as is any write that declared nothing.
     */
    func finalGate(_ workspaceId: String) async throws {
        #if DEBUG
        if let beforeGate { await beforeGate(workspaceId) }
        #endif
        let id = workspaceId.lowercased()
        try await guardsStored(id)
        // What the screens know of a write held to it, asked of them past the wait for a guard, during which they may have changed.
        if let permit = SendPermit.current, !(await permit()) { throw FamilyWriteError.notOpen }
        // Nothing awaited from here to the send's start: a proof or a guard landing now is seen.
        if heldUnderOwedGuard(id) { throw try guardOwed() }
        // A copy writes only where it was checked to stay within its place, as both sides were classed then (CopyBinding).
        if let bound = CopyBinding.current, !bound.holds(id, isFamily: isFamilyWorkspace) {
            throw DriveAPIError.server(400, FolderCapabilities.copyCrossRefused)
        }
        // Rows opened from this device's copy are for display until this session's pull reached the server's head
        // (`catchUpBeforeWriting`): a key another device replaced meanwhile, wrapped under a new folder, is lost for good.
        if id == shownWorkspace?.workspaceId.lowercased(), rowsAheadOfServer || workspace == nil { throw notCaughtUp() }
        guard isFamilyWorkspace(id) else { return }
        guard WriteIntent.decision(id) == true else { throw FamilyFailure(message: FamilyWords.couldntCheckKeys) }
        _ = try familyTargetNow(id)
        // No check of it ended accepted here since the families' list was last refused: late, until one does.
        guard let group = familyGroup(of: id), !familyStanding.waits(group) else { throw GuardError.late }
    }

    /* A write's body, with its own record of what it decided at entry (WriteIntent), for the final gate. */
    func writing<T>(_ body: () async throws -> T) async throws -> T {
        try await inWriteTurn {
            try await WriteIntent.$entry.withValue(WriteEntry(), operation: body)
        }
    }

    /*
     * A write's turn: once the catalogue's build is done, the feed's turn (`withFeedTurn`), the server's workspace, and the
     * own drive's rows at the server's head (`catchUpBeforeWriting`), held from preparing to the answer. Nested writes are in it.
     */
    func inWriteTurn<T>(_ body: () async throws -> T) async throws -> T {
        // Waited for outside the turn: its sessions take it.
        if !holdsFeedTurn, let running = catalogueBuilding { _ = await running.value }
        return try await withFeedTurn {
            try await catchUpBeforeWriting()
            return try await body()
        }
    }

    /*
     * The web worker's requireGuardKept: nothing is written into a family while the guard its last
     * acceptance handed back isn't stored (docs/optional-verification.md 2.8); reading goes on. A
     * family folder whose family isn't known here is refused while any family's guard is owed.
     */
    func requireGuardKept(_ workspaceId: String) async throws {
        try await guardsStored(workspaceId)
        try requireGuardKeptNow(workspaceId)
    }

    private func requireGuardKeptNow(_ workspaceId: String) throws {
        guard !familyGuardOwed.isEmpty else { return }
        let id = workspaceId.lowercased()
        // Any family that named it and still owes its guard holds it, the proven family's or not.
        if heldUnderOwedGuard(id) { throw try guardOwed() }
        if let groupId = familyAreaGroup[id] {
            if familyGuardOwed.contains(groupId) { throw try guardOwed() }
            return
        }
        // Named only by families whose guards are stored: written as what it is. Known to none: held while any guard is owed.
        if heldAreaGroups[id] != nil { return }
        throw try guardOwed()
    }

    /* Why a write held by a guard left owed is refused: after the session's end, that, since it may be owed only for it. */
    private func guardOwed() throws -> GuardError {
        try refuseEndedSession()
        return .unsaved
    }

    /*
     * Right before a write leaves for the server, after every await of its own (a key from the server,
     * a signature, a lookup): a sync may have committed and failed to store its guard meanwhile.
     */
    func sendingIntoFamily(_ workspaceId: String) async throws {
        // A folder a member list named but not proven a family's (a share, maybe) waits for the guard too, as a family folder.
        if isFamilyWorkspace(workspaceId) || heldAreaGroups[workspaceId.lowercased()] != nil { try await requireGuardKept(workspaceId) }
    }

    /*
     * Waits while a check of a family that holds the workspace is between its commit and its guard. That passes in a moment
     * and is no full phone: a write waits for it, and is then judged by what the check came to, so nothing is sealed under
     * a list this phone hasn't kept. At once with no check running, a guard left owed by one that failed included. One still
     * running past the wait refuses the write as merely late (`GuardError.late`), never in the words for a full phone.
     */
    private func guardsStored(_ workspaceId: String) async throws {
        let until = ContinuousClock.now + guardWait
        while guardStoring(workspaceId.lowercased()) {
            guard ContinuousClock.now < until else { throw GuardError.late }
            try await Task.sleep(for: .milliseconds(10))
        }
    }

    /* Whether a guard that couldn't be stored holds back every write into `id`, with no check running that may bring it down. */
    func heldByGuardLeft(_ id: String) -> Bool { !guardStoring(id) && (try? requireGuardKeptNow(id)) == nil }

    private func guardStoring(_ id: String) -> Bool {
        let running = Set(familyGuardDebts.filter { $0.value.left == nil }.map(\.key.groupId))
        if running.isEmpty { return false }
        guard isFamilyWorkspace(id) || heldAreaGroups[id] != nil else { return false }
        let groups = (heldAreaGroups[id] ?? []).union(familyAreaGroup[id].map { [$0] } ?? [])
        // A family folder whose family isn't known here is held by any family's guard (`requireGuardKept`).
        return groups.isEmpty || !groups.isDisjoint(with: running)
    }

    /*
     * Raised before an acceptance of `groupId` commits: this acceptance's own debt, ended by it alone (`familyGuardKept`,
     * `familyGuardLeft`). Two checks of a family overlap (FamilySync is re-entrant), and one that ends says nothing of the other.
     */
    func oweFamilyGuard(_ groupId: String) -> GuardDebt {
        let debt = GuardDebt(groupId: groupId.lowercased())
        familyGuardDebts[debt] = .running
        return debt
    }

    /*
     * This acceptance's guard is stored (or it handed none back, or it never committed): its debt goes, and so does any left
     * owed that the guard now stored covers. Never another acceptance's that still runs.
     */
    func familyGuardKept(_ debt: GuardDebt) async {
        familyGuardDebts[debt] = nil
        guard familyGuardDebts.contains(where: { $0.key.groupId == debt.groupId && $0.value.left != nil }),
              case .held(let stored)? = try? await heldFamilyGuard(debt.groupId) else { return }
        for case (let other, .left(let pin, let history)) in familyGuardDebts where other.groupId == debt.groupId {
            if Self.guardCovers(debt.groupId, stored, pin, history) { familyGuardDebts[other] = nil }
        }
    }

    /* The guard this acceptance's core handed back couldn't be stored: it stays owed, the barrier up, until a stored one covers it. */
    func familyGuardLeft(_ debt: GuardDebt, _ pin: GroupPin, of history: PinHistory) { familyGuardDebts[debt] = .left(pin, history) }

    /* The core let go of the family: what was left owed is owed no more (nothing is written under its chains). */
    func familyGuardsForgotten(_ groupId: String) {
        familyGuardDebts = familyGuardDebts.filter { $0.key.groupId != groupId.lowercased() || $0.value.left == nil }
    }

    private static func guardCovers(_ groupId: String, _ stored: GroupPin, _ owed: GroupPin, _ history: PinHistory) -> Bool {
        switch try? mergePin(groupId: groupId, current: stored, next: owed, history: history, opened: []) {
        case .behind?: true
        case .merged(let pin)?: !pinAhead(current: stored, next: pin)
        case .conflict?, nil: false
        }
    }

    /* The key of a family folder node a write puts something under (its metadata, a version), at the epoch it was opened at. */
    func writableKey(of item: Opened) async throws -> Data {
        try await requireGuardKept(item.node.workspaceId)
        guard let held = try areaLedger.writableNodeKey(workspaceId: item.node.workspaceId, nodeId: item.id) else {
            throw notOpened("Open the containing folder first.")
        }
        guard held.epoch == item.node.keyEpoch else { throw DriveAPIError.stale(Self.changedSinceOpened) }
        return held.key
    }

    /* FamilySync, for the forms family records are signed again with. */
    func useFamilyJudge(_ judge: any FamilyJudge) { familyJudge = judge }

    /*
     * The form a family folder record is signed again with (a rename's, a copy's): as the family's
     * member list judges it, never the personal trust set. Without the family's members nothing is
     * signed, as a personal rename or copy stops without whom to trust.
     */
    func familyPrior(_ record: ServedRecord, in workspaceId: String, copying: Bool) async throws -> Integrity {
        try await familyJudged { try await $0.prior(of: record, in: workspaceId) }
    }

    /* The same for a name that goes back for a key change, or for what it left: only for want of the family's members is that refused. */
    func familyKeyChangePrior(_ record: ServedRecord, in workspaceId: String) async throws -> Integrity {
        try await familyJudged { try await $0.keyChangePrior(of: record, in: workspaceId) }
    }

    private func familyJudged(_ prior: (any FamilyJudge) async throws -> Integrity) async throws -> Integrity {
        // A refusal (no family judgement, a record the member list can't vouch for) is final, not a busy server to retry;
        // only no answer, or a busy or failing server (`FamilySync.transient`), is the network's.
        let refused = DriveAPIError.server(409, "HushOS couldn’t check who wrote this, so nothing was changed. Try again later.")
        guard let judge = familyJudge else { throw refused }
        do { return try await prior(judge) } catch {
            if FamilySync.transient(error) { throw DriveAPI.noAnswer(error) }
            throw refused
        }
    }

    /*
     * After a `stale`: `folders` listed afresh, a family's once the family was checked again. A folder's next key opens only
     * under the member list that brought it, and without it the listing fails and what is held stays.
     */
    func lookAgain(_ folders: Set<String>, changedIn workspaceId: String) async throws {
        if isFamilyWorkspace(workspaceId) { try await outsideWriteTurn { await familyJudge?.recheck(workspaceId) } }
        for folder in folders { try await lookAgain(folder, in: workspaceId) }
    }

    /*
     * `item` as its folder lists it now (one in no folder: as its own listing has it), opened from that, a family's once the
     * family was checked again; nil when it isn't there, or doesn't open.
     */
    func listedNow(_ item: Opened) async throws -> Opened? {
        let workspaceId = item.node.workspaceId
        if isFamilyWorkspace(workspaceId) { try await outsideWriteTurn { await familyJudge?.recheck(workspaceId) } }
        let found = try await openListing(of: item.node.parentId ?? item.id, in: workspaceId)
        let served = item.node.parentId == nil ? found.folder : found.listing.children.first { $0.ref == item.ref }
        guard let served, let held = trustedRow(item.ref), held.node == served else { return nil }
        return held
    }

    /* A family folder listed afresh, so the ledger sees the envelopes the server serves now (a walk may have re-keyed it). */
    func lookAgain(_ folderId: String, in workspaceId: String) async throws {
        _ = try await listChildren(of: folderId, in: workspaceId)
    }
}

/*
 * What a write decided at its entry for each workspace it writes into: the first decision stands
 * (a check run again later never changes it). Carried to the final gate in a task-local.
 */
final class WriteEntry: @unchecked Sendable {
    private let lock = NSLock()
    private var decided: [String: Bool] = [:]
    private var standings: [String: FolderStanding] = [:]

    func record(_ workspaceId: String, family: Bool) {
        lock.withLock { if decided[workspaceId.lowercased()] == nil { decided[workspaceId.lowercased()] = family } }
    }

    func decision(_ workspaceId: String) -> Bool? { lock.withLock { decided[workspaceId.lowercased()] } }

    /* A family's folder as the write was first checked for it: the first stands here too. */
    func began(_ workspaceId: String, as standing: FolderStanding) {
        lock.withLock { if standings[workspaceId.lowercased()] == nil { standings[workspaceId.lowercased()] = standing } }
    }

    func standing(_ workspaceId: String) -> FolderStanding? { lock.withLock { standings[workspaceId.lowercased()] } }
}

/* How often a family's folder was let go of, by this vault and by any process; `anywhere` is nil when the shared count couldn't be read. */
struct FolderStanding: Equatable, Sendable {
    let here: Int
    let anywhere: Int?
}

/*
 * Leave the screens give a write that can't be undone, carried on its task to the final gate: a delete or a restore from
 * the Trash goes only while its run still may (a session that ended, a family check that got no answer since), and a file that
 * came through a link only while it is still meant for the folder it was sealed for.
 */
enum SendPermit {
    @TaskLocal static var current: (@Sendable () async -> Bool)?
}

enum WriteIntent {
    @TaskLocal static var entry: WriteEntry?
    static func record(_ workspaceId: String, family: Bool) { entry?.record(workspaceId, family: family) }
    static func decision(_ workspaceId: String) -> Bool? { entry?.decision(workspaceId) }
}

/* One acceptance's guard debt: raised before its core commits, and that acceptance's alone to end. */
struct GuardDebt: Hashable, Sendable {
    let groupId: String
    private let id = UUID()

    enum Standing: Sendable {
        case running
        /* The guard its core handed back and couldn't be stored, with its chain's history: owed until a stored guard covers it. */
        case left(GroupPin, PinHistory)
        var left: GroupPin? { if case .left(let pin, _) = self { pin } else { nil } }
    }
}
