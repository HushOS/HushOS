import Foundation
import HushOSClient

/* A node with its metadata opened: what every list, row and Files item is built from. */
public struct Opened: Sendable, Identifiable, Hashable {
    public let node: NodeView
    public let metadata: NodeMetadata
    /* The current version's size from its own envelope (suite 2) or row (suite 1). */
    public var contentSize: UInt64?
    /* Whether that version carries a small picture, by its envelope. */
    public private(set) var hasPicture = false
    /* In Recent: when it sorts there (`collapsedRecents`), which a folder takes from the newest of what it stands in for. */
    public var recentAt: Date?
    public var id: String { node.id }
    public var name: String { metadata.name }
    /* What a page, and a fetch for one, is keyed by: its drive as well as its id. A server picks ids, and two drives' files may have one. */
    public var pageKey: String { "\(ref.workspaceId)/\(ref.nodeId)" }
    public func page(in items: [Opened]) -> Int? { items.firstIndex { $0.pageKey == pageKey } }
    public var isFolder: Bool { node.isFolder }

    init(node: NodeView, metadata: NodeMetadata, nodeKey: Data?) {
        self.node = node
        self.metadata = metadata
        let content = nodeKey.flatMap { Opened.content(of: node, nodeKey: $0) }
        (self.contentSize, self.hasPicture) = (content?.size, content?.picture ?? false)
    }

    /* A row the batch opened, with what its version's envelope gave (`content(of:nodeKey:)` one at a time). */
    init(node: NodeView, metadata: NodeMetadata, contentSize: UInt64?, picture: Bool) {
        (self.node, self.metadata, self.contentSize, self.hasPicture) = (node, metadata, contentSize, picture)
    }

    /*
     * The current version's size, as the web's contentSize does: the metadata's size
     * belongs to the newest upload, so after an earlier version is restored it is wrong.
     */
    public var size: UInt64? {
        if isFolder { return nil }
        if let contentSize { return contentSize }
        if let text = node.currentVersion?.plaintextSize, let value = UInt64(text) { return value }
        return metadata.size
    }

    /* Metadata written for another version than the current one: a restore since the last upload. */
    var metadataIsStale: Bool {
        guard let contentSize, let sealed = metadata.size else { return false }
        return contentSize != sealed
    }

    /* When the file last changed: the uploaded file's own date, or the restore's when an earlier version came back. */
    public var modified: Date? {
        if metadataIsStale { return parseDate(node.updatedAt) ?? parseDate(metadata.modified) }
        return parseDate(metadata.modified) ?? parseDate(node.updatedAt)
    }

    /* When it last changed in HushOS (an upload, a rename, a move), whatever the file's own date: what Recent goes by, as on the web. */
    public var changed: Date? { parseDate(node.updatedAt) }

    /* A row of before the envelopes said it (suite 1) has its size beside it, and never a small picture. */
    private static func content(of node: NodeView, nodeKey: Data) -> (size: UInt64, picture: Bool)? {
        guard let current = node.currentVersion else { return nil }
        if let text = current.plaintextSize, let value = UInt64(text) { return (value, false) }
        guard let envelope = try? base64urlDecode(value: current.contentKeyEnvelope) else { return nil }
        let opened = try? HushOSCore.versionOpen(
            ctx: VersionContext(workspaceId: node.workspaceId, nodeId: node.id, versionId: current.id, objectId: current.objectId),
            suite: current.contentSuite, nodeKey: nodeKey, envelope: envelope, rowSize: nil
        )
        return opened.map { ($0.plaintextSize, $0.thumbnailBytes > 0) }
    }
    /* Suites 2 and 3 carry the thumbnail as a trailer of the object; suite 1 never had one. */
    public var hasThumbnail: Bool { !isFolder && (node.currentVersion?.contentSuite ?? 0) >= 2 }
}

public struct OpenedVersion: Sendable {
    public let content: Content
    public let versionId: String
    /* The object's layout by its own suite: under 3 the chunks run past the file into the padding. */
    public var layout: ContentLayout {
        get throws { try contentLayout(suite: content.suite, plaintextSize: content.plaintextSize, thumbnailBytes: content.thumbnailBytes) }
    }

    /* The bytes to fetch for chunk `index`; the last runs to the end of the object, padding and trailer included. */
    public func range(_ index: UInt64) throws -> ByteRange {
        try chunkRange(suite: content.suite, plaintextSize: content.plaintextSize, thumbnailBytes: content.thumbnailBytes, index: index)
    }
}

/*
 * The keys, opened on demand and kept for the life of the process: the
 * account key from the remembered device, the workspace key from the grant,
 * node keys under their parents. Nothing here is written anywhere except the
 * node-to-parent index, which lets a cold process find an item the system
 * asks about by listing the folder it was last seen in.
 */
public actor Vault {
    public nonisolated let api: DriveAPI
    let thumbnailAddresses: ThumbnailAddresses
    let session: SharedKeychain.Session
    /* Its session is over and it holds nothing any more (`letGo`): what a call under way still files goes at once. */
    private var emptied = false
    private var accountKey: Data? { didSet { if emptied { accountKey = nil } } }
    /* What a waiting upload's file was found to say (`sealUpload`), by where the file is; dropped once it is sealed. */
    var photosRead: [URL: PhotoSaid] = [:] { didSet { if emptied { photosRead = [:] } } }
    /* The same file's small picture, which for a video takes long to make (`preview`). */
    var previewsMade: [URL: Data?] = [:] { didSet { if emptied { previewsMade = [:] } } }
    /* Key numbers the server had no room for, by what asked for them (UnusedNumber). */
    var unusedNumbers: [String: UnusedNumber] = [:]
    /* Files sent through a link whose sizes were proven, and those the server was asked to take in without saying what came of it, by object (Vault+TakingIn.swift). */
    var sentProven: Set<String> = [] { didSet { if emptied { sentProven = [] } } }
    var sentAsked: [String: TakenAsk] = [:] { didSet { if emptied { sentAsked = [:] } } }
    /* The workspace as the server last answered for it (or, out of reach at the start, as kept here): what writes and keys use. */
    var workspace: WorkspaceView? {
        didSet { nodeKeys.own = shownWorkspace?.workspaceId; opened.own = shownWorkspace?.workspaceId }
    }
    private var workspaceKey: Data? { didSet { if emptied { workspaceKey = nil } } }
    /*
     * The copy kept on this device, while the server hasn't answered for the workspace yet: for drawing the catalogue from
     * this device's copy and nothing else (`displayWorkspace`). Its grant may be older than the server's.
     */
    var savedWorkspace: WorkspaceView? {
        didSet { nodeKeys.own = shownWorkspace?.workspaceId; opened.own = shownWorkspace?.workspaceId }
    }
    private var savedWorkspaceKey: Data? { didSet { if emptied { savedWorkspaceKey = nil } } }
    /* Moves on whenever the key the own drive's top folder opens under changes (`confirmed`). */
    var workspaceKeyChanges: UInt64 = 0
    /* The workspace the screens draw: the server's, or the copy kept here until the server answers. */
    var shownWorkspace: WorkspaceView? { workspace ?? savedWorkspace }
    /* By workspace and node (see NodeTable): a received share's key never answers for one of the account's own nodes. */
    var nodeKeys = NodeTable<Data>() { didSet { if emptied { nodeKeys = NodeTable() } } }
    var ownGrants = OwnGrants()
    var opened = NodeTable<Opened>() { didSet { if emptied { opened = NodeTable() } } }
    /*
     * Nodes a rotation on this device re-keyed whose subtree it hasn't finished: the epoch the server
     * applied, and the key before it, which children the walk hasn't reached are still wrapped under.
     * Kept from the moment the server applies a batch until the rotation ends, so a retry (or a listing
     * meanwhile) opens what is left.
     */
    var rotatedKeys = NodeTable<RotatedKey>() { didSet { if emptied { rotatedKeys = NodeTable() } } }
    /* Grants key changes listed that the ledger didn't hold, by id, with when this device first met each (Vault+Rotation). */
    var unknownGrants: [String: Date] = [:]
    var grantClock: @Sendable () -> Date = { Date() }
    /*
     * Key changes this device started with none of their item's running, as "<workspace>/<item>/<target>", with the stops owed
     * as each started: the ones it answers for, whoever ends it (Vault+Rotation).
     */
    var startedAfresh: [String: Set<UUID>] = [:]
    /*
     * Rows the server confirmed gone (trashed from here, a feed tombstone, a purge), by workspace and
     * node: `remove`, never `forget`, which only drops a row to be read again. Info beside the list
     * closes on these (RowStanding); a row opened again (a restore, a sync) is no longer gone.
     */
    var removedRows = Set<NodeRef>()
    /* Of those, the ones only a refill of a family folder's feed left out: off the screens, but no answer about what is kept of them. */
    var omittedRows = Set<NodeRef>()
    /* The identity in use, and the earlier ones (newest first) that shares sealed before a succession still need; see Vault+Identity. */
    var identity: IdentityKeys? { didSet { if emptied { identity = nil } } }
    var earlierIdentities: [IdentityKeys]? { didSet { if emptied { earlierIdentities = nil } } }
    /* What the last answer held of them that didn't open: the same again in the next one is there to stay. */
    var unopenedIdentities: [IdentityEnvelope] = [] { didSet { if emptied { unopenedIdentities = [] } } }
    /* The envelope `identity` was opened from, as served: what a later serving is compared with (see signingSeed). */
    var identityEnvelope: IdentityEnvelope?
    /* When the identity in use was last compared with the one the server serves (see signingSeed). */
    var identityCheckedAt: Date?
    /* The identity being opened (and upgraded), so callers that arrive meanwhile wait for it instead of upgrading twice. */
    var openingIdentity: Task<IdentityKeys, Error>?
    /* Raised by `forgetIdentity`: an open that began before it neither caches nor returns what it opened. */
    var identityGeneration: UInt64 = 0
    /* The settings key, opened under the account key (see Settings). */
    var settingsKey: Data? { didSet { if emptied { settingsKey = nil } } }
    /* The envelope `settingsKey` came out of, as the server keeps it: kept beside the rollback marks. */
    var settingsKeyEnvelope: SettingsKeyEnvelope?
    /* The contact guard (ContactGuard.swift): the app group's for this session, or a test's own. */
    var guardStore: ContactGuardStore?
    /* Tests: runs right after each guard commit, so a test can stop an act there as a crash would. */
    var afterGuardCommit: (@Sendable () throws -> Void)?
    /* The settings key the guard is sealed under, resolved at the start of each guard turn. */
    var guardKey: MarksKey? { didSet { if emptied { guardKey = nil } } }
    /* The family guard (FamilyGuard.swift): a test's own, else the app group's for this session. */
    var familyGuardOverride: FamilyGuardStore?
    /* Tests: runs right after each family guard write, so a test can stop there as a crash would. */
    var afterFamilyGuard: (@Sendable () throws -> Void)?
    /*
     * The guards owed, each acceptance's its own (GuardDebt; the web worker's `guardsOwed` and
     * `ledger.owes`): raised before an acceptance commits, gone once its guard is stored (or it had
     * none to store). A write into the family waits for the checks still running (`guardsStored`)
     * and is refused while any debt is left.
     */
    var familyGuardDebts: [GuardDebt: GuardDebt.Standing] = [:]
    var familyGuardOwed: Set<String> { Set(familyGuardDebts.keys.map(\.groupId)) }
    /* How long a write waits so, before it is refused as late; a test's may be shorter. */
    var guardWait = Duration.seconds(10)
    /* How an upload waits, in seconds, before a part, or its completion, is sent again. The app's own wait keeps a server in
       trouble from being asked without end (RetryPauseTests); a test's may be shorter. */
    var retryPause: @Sendable (Double) async throws -> Void = { try await Task.sleep(for: .seconds($0)) }
    /* How a batch of photos waits before it is asked about again; a test doesn't. */
    var backupPause: @Sendable (Double) async throws -> Void = { try await Task.sleep(for: .seconds($0)) }
    /* Each family folder route 25 named this session, lowercased, to its family. */
    var familyAreaGroup: [String: String] = [:]
    /*
     * Folders an accepted member list named, held for the write barrier only (holdAsFamilyWorkspaces):
     * never how a node opens or writes, which only folders proven a family's decide (familyWorkspaces).
     */
    var heldAreaGroups: [String: Set<String>] = [:]
    /*
     * Family folders this vault let go of (a refusal, a fork, a wipe, a folder the family stopped
     * listing): a share never refills one. This session's own, never another account's or session's.
     */
    var letGoWorkspaces: Set<String> = []
    /* The process's, whichever vault found the end: an editor that waits out a lock comes back under the next one. */
    public nonisolated var familyEnds: FamilyEnds { copySession.account.familyEnds }
    /* Whether the family of this folder ended since `count` (`FamilyEnds.count`). */
    public nonisolated func familyEnded(_ workspaceId: String, since count: Int) -> Bool { familyEnds.ended(workspaceId, of: session.userId, since: count) }
    /* How often this vault let go of each, whether or not the mirror took it: half of `FolderStanding`. */
    var letGoCounts: [String: Int] = [:]
    /* Rows this vault let go of with their workspace (a proof, a forget), for the screens to drop with their pictures. */
    var evictedRows: Set<String> = []
    /* What was let go of since the last call: the screens drop those rows and their thumbnails. */
    public func takeEvicted() -> Set<String> {
        defer { evictedRows = [] }
        return evictedRows
    }
    /*
     * The rows (and keys) a family's area ledger opened. A family folder's row and key are served
     * only when they came this way: one a share mount (or any write's answer) left there is never
     * answered for a family's item, never decrypted with, and goes when the ledger is asked again.
     */
    var ledgerOpened: Set<NodeRef> = []    /* The guard's turn (`withGuardTurn`): whether an act holds it, and who waits for it, in order. */
    var guardBusy = false
    var guardWaiting: [CheckedContinuation<Void, Never>] = []
    /*
     * By contact, the settings an upgrade was found not to fit: until they change, another look at one of the many items
     * shared with them would read them and fail to save them again.
     */
    var upgradesWithoutRoom: [String: UInt64] = [:]
    /* The upgrade links asked for on their own (`withUpgrade`), by contact and served key version, and when; no link for none yet. */
    var upgradesAsked: [String: (link: ServedUpgrade?, at: Date)] = [:]
    /* Contacts looked up for display, by lowercased email, with when (`cachedLookup`). */
    var lookedUp: [String: (contact: Contact, at: Date)] = [:] { didSet { if emptied { lookedUp = [:] } } }
    /* People found changed this session (`accountChanges`), by lowercased id. */
    var noticedChanges: [String: AccountChange] = [:] { didSet { if emptied { noticedChanges = [:] } } }
    /* The pins as the last settings read had them (see `knownPins`). */
    var lastPins: [String: ContactPin] = [:] { didSet { if emptied { lastPins = [:] } } }
    /* Whose signatures this person can check, built from the identities and the verified pins (see Integrity); a load that fails is not kept. */
    var trustedSigners: TrustedSigners? { didSet { if emptied { trustedSigners = nil } } }
    /* Raised by `forgetSigners` (and so by `forgetIdentity`): a set built from what was forgotten meanwhile is not kept. */
    var signersGeneration: UInt64 = 0
    var parents: [String: String]
    /*
     * Family feed rows whose named folder couldn't be listed (gone or trashed) and that were asked
     * again once, by the row they were (its change sequence and folder): the same row failing again
     * is a verdict, a newer one (moved meanwhile) is read afresh. This process only; a cold one asks once more.
     */
    var feedSuspects: [NodeRef: String] = [:]
    /* How far the feed was read for each folder listed for a change made on disk, and what was in it and put in it since (Vault+Disk.swift). */
    var diskListed: [String: (seq: Int, ids: Set<String>)] = [:]
    private var index: ParentIndex?
    /* The file as this process last read it, and what it has still to write there. */
    private var indexRead: Date?
    private var unsaved: [String: String] = [:]
    private var unsavedForgotten: Set<String> = []
    /* The tree mirror on disk and the catalogue built from it (see Vault+Catalogue); a test sets its own. */
    var mirror: Mirror?
    /* Rows asked of the change feed per page; the server serves at most 500. */
    var feedPage = 500
    /* The mirror's turn (`withFeedTurn`): whether a pull or a read of it holds it, and who waits, in order. */
    var feedBusy = false
    var feedWaiting: [CheckedContinuation<Void, Never>] = []
    /* Shares the last pass couldn't seal again for want of an answer (`finishReseals`), and when the next pass may go. */
    var resealsOwed = false
    var resealRetry = OwedRetry()
    /* Items whose keys are still to change since a share or link of theirs was stopped. */
    var rotationsOwed: RotationsOwed { owedStore ?? RotationsOwed(session: copySession) }
    /* A test's own place for them. */
    var owedStore: RotationsOwed?
    /* What moves and renames replaced, still to be looked at (Vault+Kept): what each drive's feed said last, by lowercased workspace, and how far the passes are. */
    var keptSaid: [String: KeptSaid] = [:]
    /* Items set aside that a look here found nothing opens, at the change number each had then (Vault+Looks). */
    var shutHere: [NodeRef: UInt64] = [:]
    /* What this phone keeps of the backup record, as last read or written here (Vault+Backup). */
    var backupHeld: BackupKept? { didSet { if emptied { backupHeld = nil } } }
    /* What keeps this account's photos (Vault+Photos), and what it hasn't heard of yet. */
    public internal(set) var photoKeeper: PhotoKeeper?
    let photoNews = PhotoNews()
    /* Another number since the keeper opened its index: that drive was refused, or this account's is another one. */
    var photoLife: UInt64 = 0
    let photoName = photoAttribute()
    /* The folders the account's devices back up to, once known, and for each folder asked about whether it stands in one. */
    var backupFolders: Set<String>?
    var photoBackedUp: [String: Bool] = [:]
    /* This device's id in the account, in place of the keychain's: a test's own. */
    var backupDeviceId: String?
    /* A yes is written right after the share it is for, so a look in between finds the share alone: the rest before the second. */
    var backupRest: Duration = .seconds(5)
    /* How long a walk rests when the server has had too many looks from this account (429). */
    var lookRest: Duration = .seconds(10)
    var keptWalks: [String: KeptWalk] = [:] { didSet { if emptied { keptWalks = [:] } } }
    var keptRunning: Set<String> = []
    var keptLooks: KeptLooks { keptLooksStore ?? KeptLooks(session: copySession) }
    /* A test's own place for them. */
    var keptLooksStore: KeptLooks?
    /* What key changes replaced in family folders (Vault+Replaced): how far the passes are, and how often each item was put right here. */
    var replacedWalks: [String: ReplacedWalk] = [:] { didSet { if emptied { replacedWalks = [:] } } }
    /* When what this phone can open there was last found to be as it was. */
    var replacedProbed: [String: Date] = [:]
    var replacedTries: [NodeRef: Int] = [:]
    var replacedLooks: KeptLooks {
        var looks = keptLooks
        looks.file = "replaced-looks.json"
        return looks
    }
    /* Folders where only files are left to ask, at the change number of each: not over a connection that costs the person. */
    var replacedCostly: [String: Int] = [:]
    var filesCost: @Sendable () -> Bool = { NetworkWatch.shared.metered }
    /* How long a key change rests when the server has answered too many questions about what is kept. */
    var keptRest: Duration = .seconds(10)
    /* What builds over a built catalogue found different, until a sync returns it (Vault+Catalogue `takeOwed`). */
    var catalogueOwed: Set<String> = []
    public var catalogueState: CatalogueState = .idle {
        // Whoever waits for rows to open (`whileOpening`) looks again: the build is done with this device's copy, or stopped.
        didSet {
            if catalogueState != oldValue { tellOpening() }
            // What changed while it couldn't be asked is known to nobody.
            if catalogueState == .ready, oldValue != .ready { photoNews.everything() }
            // Stopped after the screens may have drawn from it (this device's copy, then a refusal, a sign-out, a server too
            // old): they let go of what they drew (`takeCatalogueWithdrawn`).
            if case .failed = catalogueState, oldValue == .ready || oldValue == .building {
                catalogueWithdrawn = true
                catalogueRedrawOwed = true
                catalogueWithdrawalTold = true
            }
            // Building or ready again: the screens may draw from it, so its next withdrawal is news.
            if catalogueState == .building || catalogueState == .ready { catalogueWithdrawalTold = false }
        }
    }
    /* The catalogue stopped answering since the screens last asked (`takeCatalogueWithdrawn`). */
    var catalogueWithdrawn = false
    /* Moves on with every withdrawal (`withdrawCatalogue`): a build or pull under way checks it before it says ready. */
    var catalogueWithdrawals: UInt64 = 0
    /* Moves on with every refusal of the own drive (`letGoOfRefused`), and the last one: a feed session under way ends with it. */
    var driveRefusals: UInt64 = 0
    var lastRefusal: Error?
    /* The copy of a refused drive that the disk didn't let go of: tried again before the copy is read or written over. */
    private var refusedCopy: RefusedCopy?
    /* `heard`: `Mirror.driveRefusals` as it was then. Moved since, another process took the copy, and what is there is a newer one. */
    private struct RefusedCopy { let workspaceId: String?, heard: Int? }
    /* `Mirror.driveRefusals` as the catalogue last read this device's copy: moved since, another process heard the drive refused. */
    var refusalsRead: Int?
    /* Withdrawn since the catalogue was last ready: the next build that is owes the screens every row (`performBuild`). */
    var catalogueRedrawOwed = false
    /*
     * The screens were told of a withdrawal and nothing has built since, so nothing was drawn from the catalogue since either:
     * another withdrawal of the same (a read withdrew it, then the build under way heard the same end) isn't told again.
     */
    var catalogueWithdrawalTold = false

    /* Whether the catalogue stopped answering since this was last asked: the screens drop what they drew from it. Once. */
    public func takeCatalogueWithdrawn() -> Bool {
        defer { catalogueWithdrawn = false }
        return catalogueWithdrawn
    }
    /* Who waits for the next batch of rows the catalogue opens (`whileOpening`). */
    var openingWaiters: [CheckedContinuation<Void, Never>] = []
    /* The folders the screens last showed, newest last: the feed opens them before the rest (`want`). */
    var wantedFolders: [String] = []
    /* Recent's rows as this device's copy has them, picked by the server's times before anything opened (`Mirror.recentIds`). */
    var recentPicked: (ids: [String], all: Bool)?
    /* How many of those are picked: four times Recent's 60, as folders stand in for what they hold. A test picks fewer. */
    var recentPick = 4 * 60
    /* The Trash was asked for from this device's copy (`trashFromDevice`): its rows open with the first ones. */
    var trashWanted = false
    /*
     * The screens asked for a folder or Recent's rows since the last batch of rows opened (`want`): the next batch is what
     * they wait for, and opens on the performance cores, on the actor. Every other batch opens away from it, at utility
     * priority, on few cores (Vault+Batch, docs/fast-open-design.md rule 4).
     */
    var openWanted = false
    /* How many rows a batch the screens didn't ask for holds before it opens away from the actor; a test opens every one away. */
    var openAwayFrom = OpenCores.awayFrom
    /* Tests: runs while a batch is away from the actor, after it opened and before it is filed (a listing landing meanwhile). */
    var whileOpeningAway: (@Sendable () async -> Void)?
    /* Tests: runs after each batch of rows the catalogue opens, before the build goes on (a screen asking meanwhile). */
    var afterOpenBatch: (@Sendable () async -> Void)?
    func setAfterOpenBatch(_ hook: (@Sendable () async -> Void)?) { afterOpenBatch = hook }
    /* A test's turn just before a feed batch is written to the mirror, after the session was last looked at. */
    var beforeMirrorCommit: (@Sendable () async -> Void)?
    func setBeforeMirrorCommit(_ hook: (@Sendable () async -> Void)?) { beforeMirrorCommit = hook }
    /* Why the build's pull of the server failed, for the syncs that waited for it (`sync`). */
    var catalogueBuildError: Error?
    /*
     * A pull has reached the end of the feed since the catalogue was built: until then it is this device's copy, which may lack
     * what another device trashed since. The Trash, which Empty Trash counts before the server deletes everything, waits for it.
     */
    var catalogueCaughtUp = false
    /* Batches of the Trash the server was asked to empty, and how many of them the last pull that got to the end began after: what one took is in the catalogue until then (`catalogueTrash`). */
    var emptyings = 0, emptyingsPulled = 0
    /* A feed session has rows out to open: lists may lack some of what it brought until it is done. */
    var catalogueOpening = false
    /* The most a rotation request's body weighs here (`rotationParts`); tests lower it to send each node alone. */
    var rotationPartBytes = rotationRequestBytes
    /* Rows of the own drive that came and didn't open here: shown as such, and tried again when they or a key above changes. */
    var catalogueClosed: [NodeRef: NodeView] = [:] { didSet { if emptied { catalogueClosed = [:] } } }
    /* The shared crate's feed for the own workspace (Vault+Catalogue `clientFeed`), and which workspace it is for. */
    var feedClient: HushOSClient.Feed? { didSet { if emptied { feedClient = nil } } }
    var feedClientWorkspace: String?
    /* The crate's feed has built its tree: it answers for the own workspace from then on. */
    var feedHasTree = false
    /* The tree went with a refused drive (`letGoOfRefused`), while rows opened from it stay here: brought to the head before a write, as the tree's are. */
    var rowsOutlivedTree = false
    /* Why the catalogue can't be built that no retry mends (a server too old for this app): the screens say it once. */
    public internal(set) var catalogueBlocked: String?
    /*
     * Ids this drive's tree held and no longer does (deleted, or left out by a refill): a kept copy from before copies named
     * their drive is this drive's (`Offline.refreshOffline`). Never proof it is gone: the server is asked that.
     */
    var feedDeleted: Set<String> = []
    /*
     * The tree holds the whole workspace as of its cursor: false while it was opened from a mirror cut off mid-refill. A
     * folder isn't listed from a tree that may lack some of it: a kept folder's walk would take what is missing for gone.
     */
    var catalogueWhole = false {
        didSet { if catalogueWhole, !oldValue { photoNews.everything() } }
    }
    /* The build in flight, so a second caller waits for it rather than returning before it is done. */
    var catalogueBuilding: Task<Bool, Never>?
    /* Which workspace a node not opened yet lives in, when the caller knows (a kept folder in a share, after a relaunch). */
    var workspaceHints: [String: String] = [:]
    public func hint(workspace: String, for nodeId: String) { workspaceHints[nodeId] = workspace }

    /* What the server said of items while this vault answers for the Files app and that isn't in the mirror yet (`note`), by lowercased workspace. */
    var notesOwed: [String: ItemsSaid.Of] = [:]
    /* Said by the Files extension as it starts: its vaults `hear`. */
    public nonisolated(unsafe) static var inFiles = false
    /* The kept cards known to say their item's name as it is: the version of its record each was found or written at (`renewCards`). */
    var cardsRenewed: [KeptPlace: UInt64] = [:]
    /* The top folder being made, so callers that arrive meanwhile wait for it instead of making a second. */
    var makingRoot: Task<WorkspaceView, Error>?
    /* The workspace being read, so callers that arrive meanwhile (the first list and the live sync at launch) share it. */
    var loadingWorkspace: Task<WorkspaceView, Error>?
    /* What is kept made ready to be kept in (`startKept`), once for this vault. */
    var keptStarted: Task<Void, Error>?
    /* What an earlier HushOS kept readable is being sealed (`sealKept`). */
    var sealingKept = false
    /* The server's read of the workspace while the copy kept here answers for the screens (`confirmWorkspace`). */
    var confirmingWorkspace: Task<Void, Never>?

    /* One settings read for the readers that only look (`settingsToLook`, Settings.swift), and what drops it. */
    var settingsCopy: SettingsCopy? { didSet { if emptied { settingsCopy = nil } } }
    var settingsWrites: UInt64 = 0
    /* The latest settings this vault read or saved, however long ago: what a read whose answer came after them goes on with. */
    var latestSettings: Settings? { didSet { if emptied { latestSettings = nil } } }
    /* The clock the reuse window is measured on (tests move it). */
    var settingsNow: @Sendable () -> ContinuousClock.Instant = { ContinuousClock.now }
    /* The clock a photo's owed record is given up by (tests move it). */
    var photoNow: @Sendable () -> Date = { Date() }
    /* Each received share's role by its root, by lowercased workspace, as last listed (`mountShares`). */
    var shareRoles: [String: [String: String]] = [:] { didSet { if emptied { shareRoles = [:] } } }
    /* The ends of shares' envelopes that didn't open here (listShares). */
    var sharesShut: Set<String> = []
    /* The newest list of shares answered, taken in or being taken in, by its number (listShares). */
    var sharesTaken: (number: Int, list: Task<[ShareMount], Error>)? { didSet { if emptied { sharesTaken = nil } } }
    /* GET /shares/mine on its way from the sharing listing, which the upgrade pass joins rather than asking again. */
    var sharedByMeRequest: Task<SharedByMeResponse, Error>?

    /*
     * The family write rules and keys (the core's `AreaLedger`, one per unlocked session in this
     * process): every family folder node opens through it, so a family folder is read only under
     * a member list the core accepted (FamilySync), and every write there takes its keys from it.
     */
    public nonisolated let areaLedger = AreaLedger()
    /* Every family folder route 25 named this session, lowercased: refused by the personal key path whatever the ledger holds. */
    var familyWorkspaces: Set<String> = []
    /* Each family folder's index for search and Recent (Vault+FamilyIndex), by lowercased workspace: for the session; its rows are in the mirror. */
    var areaIndexes: [String: AreaIndex] = [:] { didSet { if emptied { areaIndexes = [:] } } }
    /* Family folders let go of whose sealed rows the mirror couldn't delete yet (`rowsGone`). */
    var rowsOwed: Set<String> = []
    /* Family folders refused whose count and mark the mirror couldn't move yet (`refusalsKept`): their sealed rows stay. */
    var refusalsOwed: Set<String> = []
    /* A pull of a family folder's feed under way, by workspace, with who waits for its turn. */
    var areaTurns: [String: [CheckedContinuation<Void, Never>]] = [:]
    /* The family folders' mirror where this phone has none on its disk. */
    var areaMemory: Mirror?
    /* Opens the mirror's file, whether or not it opened as this vault was made; nil where the phone has no place for one. */
    var mirrorOnDisk: (@Sendable () -> Mirror?)?
    /* The mirror's file opened since, where it didn't as this vault was made: for what `diskMirror` answers alone. */
    var laterMirror: Mirror?
    /* Each family's last check that ended accepted (`familyChecked`), and what one under way began with (`familyChecking`). */
    var familyChecks: [String: AcceptedCheck] = [:]
    var checksBegun: [String: [String: Int]] = [:]
    var familyCheckCount: UInt64 = 0
    /* Things kept from a family folder that its feed didn't name, asked about by themselves and still there (FamilyKeeps.swift). */
    var keptAsked: Set<NodeRef> = []
    /* Tests: runs after a listing page arrives, before it is opened (a forget landing there). */
    var afterListingPage: (@Sendable () async -> Void)?
    /* The family's sync, for the forms family records are signed again with (weak: it holds this vault). */
    weak var familyJudge: (any FamilyJudge)?
    /* Told when a save begins to wait for room, and when it goes on (`showRoomWaits`). */
    var roomWaits: (@Sendable (String, Bool) -> Void)?

    /*
     * The session of the account this vault was made in (CopySession), taken once, here: every
     * copy it makes, every sweep and forget of copies, and its family sync's records keep to it,
     * never to whichever session is open when they run. Once that session ended (a sign-out,
     * another sign-in), nothing of this vault's writes or deletes a copy or a record, so a late
     * task of a replaced vault can't touch the next session's.
     */
    public nonisolated let copySession: CopySession
    /* Made in this order in the process: a vault made earlier never takes a later one's place (FamilySync.shared). */
    nonisolated let serial: UInt64

    /*
     * `account`: the copies' session epoch the vault keeps to (the process's; a test's own in a test). `copies`: the epoch
     * taken before `session` was read, for a caller that read it (`fromKeychain`).
     */
    public init(api: DriveAPI, session: SharedKeychain.Session, account: CopyEpoch = .process, copies: CopySession? = nil) {
        self.api = api
        self.session = session
        thumbnailAddresses = ThumbnailAddresses { try await api.thumbnails(workspaceId: $0, versionIds: $1) }
        copySession = copies ?? TemporaryCopies.session(account)
        serial = Self.made.next()
        defer {
            api.writeGate.set { [weak self] workspaceId in try await self?.finalGate(workspaceId) }
            if Self.inFiles { hear() }
        }
        // Copies an earlier version left flat, a share's among them, whose workspace nothing records: gone before any opens.
        TemporaryCopies.dropFlatCopies()
        // In the group's `local` folder, which is out of backups however these files are rewritten.
        let container = AppGroup.container.map { _ in Unbacked.local }
        index = container.map { ParentIndex(file: $0.appendingPathComponent("files-parents.json")) }
        indexRead = index?.version()
        parents = index?.read() ?? [:]
        // Of a session no longer stored it writes nothing: its wipe may have been before the mirror was opened.
        if let file = container?.appendingPathComponent("mirror.sqlite") {
            let open: @Sendable () -> Mirror? = { Mirror(url: file, stands: { SharedKeychain.session == session }) }
            (mirrorOnDisk, mirror) = (open, open())
        }
    }

    #if DEBUG
    /* Tests: the index of a test's own, as a process starting reads it. */
    func adopt(index: ParentIndex) {
        self.index = index
        indexRead = index.version()
        parents = index.read()
    }
    #endif

    /*
     * The vault of the keychain's session: one per session per process, whoever asks (the app's
     * model, the background queue, an extension). Two vaults for one session would hold two area
     * ledgers and, through `FamilySync.shared(for:)`, two family syncs, so a join, a sync and a
     * queued family upload would no longer take turns per family.
     */
    /* None under a session that is over or suspended, whichever process heard so. */
    public static func fromKeychain() -> Vault? { current.vault { SharedKeychain.sessionInUse } }

    /* A copy of an item, kept to this vault's session (and a family folder's forget generation): FamilyCopyGate. */
    public nonisolated func copyGate(familyWorkspace: String?) -> FamilyCopyGate {
        var gate = TemporaryCopies.copyGate(familyWorkspace: familyWorkspace, session: copySession)
        gate.session = api.session
        return gate
    }

    private static let made = Counter()

    final class Counter: @unchecked Sendable {
        private let lock = NSLock()
        private var value: UInt64 = 0
        func next() -> UInt64 { lock.withLock { value &+= 1; return value } }
        var now: UInt64 { lock.withLock { value } }
    }

    /* Sign-out, deletion, a removed device: the session's vault is closed, and the keys it holds go. */
    public static func forgetCurrent() { current.forget() }

    /* The app was locked: the session's vault holds nothing any more, and the next one made of it opens nothing before the unlock. */
    static func lockCurrent() { current.forget(locked: true) }

    static let current = Current()

    /* The vault of `session` in this process (`fromKeychain`'s), for a caller that already admitted the session. */
    public static func shared(for session: SharedKeychain.Session) -> Vault { current.vault(for: session) }

    /*
     * A Files location lets go of its family, whose `vault` is this process's shared one. Its session over (`signedIn`: the one
     * open now), the vault closes and its families' sync goes; a location taken away under a session that stands leaves both to the
     * locations that go on.
     */
    public static func letGo(ofShared vault: Vault, signedIn: SharedKeychain.Session?) { letGo(ofShared: vault, signedIn: signedIn, current: current) }

    static func letGo(ofShared vault: Vault, signedIn: SharedKeychain.Session?, current: Current) {
        guard signedIn != vault.session || !vault.copySession.stands else { return }
        FamilySync.forget(vault)
        current.forget(vault)
    }

    final class Current: @unchecked Sendable {
        private let lock = NSLock()
        private var held: Vault?

        /*
         * The epoch first, then the session: one read just before a sign-out, whose vault was made just after it, got the next
         * session's epoch and wrote as it. Moved since: what is stored now is read again.
         */
        func vault(stored: () -> SharedKeychain.Session?, account: CopyEpoch = .process) -> Vault? {
            while true {
                let copies = TemporaryCopies.session(account)
                guard let session = stored() else { return nil }
                if copies.stands { return vault(for: session, copies: copies) }
            }
        }

        func vault(for session: SharedKeychain.Session, copies: CopySession? = nil) -> Vault {
            lock.withLock {
                // A vault whose session ended (a sign-out or sign-in since) is never handed out again, whatever it holds.
                if let held, held.session == session, held.copySession.stands, !held.isOver { return held }
                held?.close()
                let made = Vault(api: DriveAPI(session: session), session: session, copies: copies)
                held = made
                return made
            }
        }

        func forget(locked: Bool = false) {
            lock.withLock {
                held?.close(locked: locked)
                held = nil
            }
        }

        /* Closes `ended`, and lets go of it if it is still the one held: by now that may be the next session's. */
        func forget(_ ended: Vault) {
            lock.withLock {
                if held === ended { held = nil }
                ended.close()
            }
        }
    }

    private func seen(_ id: String, in parent: String) {
        parents[id] = parent
        unsaved[id] = parent
    }

    /* This process's own changes, over what the others wrote; never once the session ended, whose sign-out took the file. */
    private func saveIndex() {
        guard let index, !unsaved.isEmpty || !unsavedForgotten.isEmpty else { return }
        let (seen, forgotten) = (unsaved, unsavedForgotten)
        let wrote = copySession.whileOpen {
            index.change { disk in
                if !forgotten.isEmpty { disk = disk.filter { !forgotten.contains($0.key.lowercased()) && !forgotten.contains($0.value.lowercased()) } }
                disk.merge(seen) { _, mine in mine }
            }
        }
        guard wrote == true else { return }
        unsaved = [:]
        unsavedForgotten = []
    }

    /* The folder an item was last seen in, by this process or another since. */
    func lastSeen(_ id: String) -> String? {
        // What another wrote since is newer than what was read here: an item may have moved. Only what isn't written yet goes over it.
        if let index, let version = index.version(), version != indexRead {
            indexRead = version
            parents = index.read().filter { !unsavedForgotten.contains($0.key.lowercased()) && !unsavedForgotten.contains($0.value.lowercased()) }
            parents.merge(unsaved) { _, mine in mine }
        }
        return parents[id]
    }

    func remember(_ listing: Listing) {
        var changed = false
        // A newer row kept over an older one in this listing keeps its own parent (a move this listing doesn't know of).
        func kept(_ node: NodeView) -> Bool { opened[node.ref].map { !node.isOlder(than: $0.node) } ?? true }
        for child in listing.children where parents[child.id] != listing.folder.id && kept(child) {
            seen(child.id, in: listing.folder.id)
            changed = true
        }
        for node in listing.ancestors + [listing.folder] where kept(node) {
            if let parent = node.parentId, parents[node.id] != parent {
                seen(node.id, in: parent)
                changed = true
            }
        }
        if changed { saveIndex() }
    }

    /* Family folder ids leave the index on disk when their family is forgotten here. */
    func forgetParents(_ ids: Set<String>) {
        guard !ids.isEmpty else { return }
        func gone(_ entry: (key: String, value: String)) -> Bool { ids.contains(entry.key.lowercased()) || ids.contains(entry.value.lowercased()) }
        parents = parents.filter { !gone($0) }
        unsaved = unsaved.filter { !gone($0) }
        // Whether or not this process knew of them: another may have written them.
        unsavedForgotten.formUnion(ids)
        saveIndex()
    }

    func rememberParent(_ id: String, parent: String) {
        guard parents[id] != parent else { return }
        seen(id, in: parent)
        saveIndex()
    }

    /*
     * Many at once, the index written once. It is one file, read and written whole under a lock the app shares with Files: a
     * row at a time, a first load of 10,000 items wrote it 10,000 times.
     */
    func rememberParents(_ nodes: some Sequence<NodeView>) {
        var changed = false
        for node in nodes {
            guard let parent = node.parentId, parents[node.id] != parent else { continue }
            seen(node.id, in: parent)
            changed = true
        }
        if changed { saveIndex() }
    }

    func unlockAccount() throws -> Data {
        // Over, the device's bundle may be the next person's.
        try standing()
        if let accountKey { return accountKey }
        guard let device = try AppLock.shared.device() else { throw DriveAPIError.notAuthenticated(session: api.session.tag) }
        let key = try deviceRestore(bundle: device.bundle, deviceKey: device.deviceKey)
        try standing()
        accountKey = key
        return key
    }

    /*
     * What the end of the session leaves in memory (`close`): nothing. The keys that are this account's own are overwritten
     * (`Data.wipe`), the rest let go of.
     */
    func letGo() {
        accountKey?.wipe()
        workspaceKey?.wipe()
        savedWorkspaceKey?.wipe()
        settingsKey?.wipe()
        nodeKeys.wipe()
        emptied = true
        (accountKey, workspaceKey, savedWorkspaceKey, settingsKey, guardKey) = (nil, nil, nil, nil, nil)
        (nodeKeys, opened, rotatedKeys) = (NodeTable(), NodeTable(), NodeTable())
        (identity, earlierIdentities, identityEnvelope, openingIdentity) = (nil, nil, nil, nil)
        (workspace, savedWorkspace, settingsCopy, latestSettings) = (nil, nil, nil, nil)
        (lookedUp, lastPins, trustedSigners, noticedChanges) = ([:], [:], nil, [:])
        (upgradesWithoutRoom, upgradesAsked) = ([:], [:])
        (feedClient, catalogueClosed, areaIndexes) = (nil, [:], [:])
        (photosRead, previewsMade, unusedNumbers) = ([:], [:], [:])
        (keptWalks, replacedWalks, backupHeld) = ([:], [:], nil)
        letGoOfPhotos()
        (sentProven, sentAsked, shareRoles, sharesTaken, unopenedIdentities) = ([], [:], [:], nil, [])
    }

    public func loadWorkspace() async throws -> WorkspaceView {
        try standing()
        if let workspace { return workspace }
        // One read at a time: a caller arriving while it is under way (at launch, the first list and the live sync) waits
        // for it rather than fetching, opening and caching the workspace a second time.
        if let loadingWorkspace { return try await loadingWorkspace.value }
        let task = BackupTurn.apart { Task { try await self.readWorkspace() } }
        loadingWorkspace = task
        defer { if loadingWorkspace == task { loadingWorkspace = nil } }
        return try await task.value
    }

    private func readWorkspace() async throws -> WorkspaceView {
        if let workspace { return workspace }
        // Kept sealed in the mirror, so a start without network still opens the drive.
        let key = "workspace:\(session.userId)"
        let view: WorkspaceView
        let refusals = driveRefusals
        // A copy still to go from an earlier refusal goes first: left for later, it would take what is saved here with it.
        _ = refusedCopyGone()
        // As many refusals as every process heard before this was asked (`Mirror.putDriveDocument`): Finder may hear one meanwhile.
        let asked = mirror?.driveRefusals
        let grant: GrantView
        do {
            (view, grant) = try await askWorkspace()
        } catch DriveAPIError.transport(let message) {
            // Out of reach: the copy kept here answers for reading, as it did before, but isn't taken for the server's. Asked
            // again at the next read and sync (`confirmWorkspace`); writes wait for the server's (`catchUpBeforeWriting`).
            if let shown = savedWorkspace ?? savedCopy() { return shown }
            throw DriveAPIError.transport(message)
        }
        // Opened before anything is kept: a grant that doesn't open never replaces the copy that does.
        let opened = try workspaceOpen(userId: session.userId, accountKey: try unlockAccount(), grant: grant.grant)
        keepWorkspace(view, as: key, asked: asked)
        workspaceKey = opened
        // An account that never opened Drive has no top folder yet: made here, once, for the app,
        // the Files app and background transfers alike, as the web makes it on first open.
        let ready = try await ensureRoot(view)
        // Refused while either was out, by another request (its feed): what is here is from before, and isn't opened from.
        do { try refuseRefused(since: refusals) } catch {
            workspaceKey = nil
            throw error
        }
        if ready.root != view.root { keepWorkspace(ready, as: key, asked: asked) }
        workspace = ready
        confirmed(ready, key: opened)
        return ready
    }

    /*
     * The server's workspace, asked now. Refused, or the session ended: what was drawn from the copy kept here goes, wherever
     * the read came from (the screens' confirmation, a sync, a write, Files); refused, the copy itself too, also where nothing
     * was drawn from it.
     */
    func askWorkspace() async throws -> (view: WorkspaceView, grant: GrantView) {
        let view: WorkspaceView
        do { view = try await api.workspace() } catch let error where Self.ends(error) {
            try standing()
            if savedWorkspace != nil || feedHasTree { withdrawCatalogue(because: error) } else { letGoOfRefused(nil, because: error) }
            throw error
        }
        // An answer that lands after this account's session ended (signed out here, or suspended by a 401 anywhere) is nobody's.
        if let ended = sessionEnded() {
            if savedWorkspace != nil || feedHasTree { withdrawCatalogue(because: ended) }
            throw ended
        }
        guard let grant = view.grant else {
            let refused = DriveAPIError.notFound(DriveAPIError.unloaded)
            if savedWorkspace != nil || feedHasTree { withdrawCatalogue(because: refused) } else { letGoOfRefused(nil, because: refused) }
            throw refused
        }
        return (view, grant)
    }

    /*
     * Kept for the next start, only while this account's session stands and the drive wasn't refused since `asked`, here and in
     * every other process, and not beside a refused copy the disk still holds.
     */
    private func keepWorkspace(_ view: WorkspaceView, as key: String, asked: Int?) {
        guard refusedCopy == nil, let data = try? JSONEncoder().encode(view) else { return }
        try? mirror?.putDriveDocument(key, data, gate: copyGate(familyWorkspace: nil), asked: asked)
    }

    /*
     * The workspace for drawing the catalogue from this device's copy, and for nothing else (docs/fast-open-design.md,
     * rule 1): the copy kept here, opened with no round trip, while the server is asked behind it (`confirmWorkspace`). Its
     * grant may be one the server has replaced. Writes, documents, Files and Finder's changes, rotations and shares take
     * `loadWorkspace`, the server's. Never under a suspended session.
     */
    func displayWorkspace() async throws -> WorkspaceView {
        try standing()
        if let workspace { return workspace }
        if let shown = savedWorkspace ?? savedCopy() {
            _ = confirmWorkspace()
            return shown
        }
        return try await loadWorkspace()
    }

    /*
     * The server's own refusal of the drive (this account no longer has it, or it is gone) takes the copy kept here off the
     * disk, and out of this vault with it: left on disk, the next build, or the next start without a network, would show it
     * again. The disk first, in one step, so a process stopped in between starts without it. `workspaceId` is the drive
     * refused, nil for whichever this account had. No answer, a session's end and a server too old take nothing from the disk
     * (`failure`; a sign-out wipes it all), nor does a vault whose session ended here: the copy is the next session's by then.
     * Files kept offline are not of this copy, and go by their own rules (Offline).
     */
    func letGoOfRefused(_ workspaceId: String?, because error: Error) {
        guard !isOver, Self.failure(error) == .refused else { return }
        refusedCopy = RefusedCopy(workspaceId: workspaceId, heard: mirror?.driveRefusals)
        _ = refusedCopyGone()
        letGoOfOpened(workspaceId, because: error)
    }

    /* The refused drive out of this vault: its workspace and key, and the tree. */
    private func letGoOfOpened(_ workspaceId: String?, because error: Error) {
        driveRefusals &+= 1
        lastRefusal = error
        beginPhotosAgain()
        func of(_ other: String?) -> Bool { workspaceId == nil || other?.lowercased() == workspaceId?.lowercased() }
        if of(savedWorkspace?.workspaceId) { (savedWorkspace, savedWorkspaceKey) = (nil, nil) }
        if of(workspace?.workspaceId) { (workspace, workspaceKey) = (nil, nil) }
        if of(feedClientWorkspace) {
            if feedHasTree { rowsOutlivedTree = true }
            (feedClient, feedClientWorkspace, feedHasTree, catalogueWhole) = (nil, nil, false, false)
        }
    }

    /*
     * Another process (Finder's or Files' extension) heard the drive refused, and took the copy, since the catalogue here was
     * read from it: what is open here goes too, before it answers once more. Whether it did. A count that can't be read says
     * nothing.
     */
    func refusedElsewhere() -> Bool {
        guard let read = refusalsRead, let now = mirror?.driveRefusals, now != read else { return false }
        refusalsRead = now
        // A session under way ends as one that broke off, not as refused itself: that would take away what was fetched since.
        letGoOfOpened(nil, because: DriveAPIError.transport("HushOS is catching up with a change. Try again."))
        stopCatalogue(because: DriveAPIError.notFound(DriveAPIError.unloaded))
        return true
    }

    /*
     * Whether nothing is left on disk of a drive the server refused, tried again here when the disk was busy.
     */
    func refusedCopyGone() -> Bool {
        guard let mirror else { return true }
        let key = "workspace:\(session.userId)"
        guard let refused = refusedCopy else { return true }
        if let heard = refused.heard, let now = mirror.driveRefusals, now != heard {
            // Gone already.
        } else if copySession.whileOpen({ mirror.forgetDrive(refused.workspaceId, document: key) }) == false { return false }
        // Its own, heard here already.
        if refusalsRead != nil { refusalsRead = mirror.driveRefusals }
        refusedCopy = nil
        return true
    }

    /* The workspace this vault holds, or the copy kept here, with nothing asked of the server; nil without either, and once the copy was withdrawn. */
    func workspaceFromDevice() -> WorkspaceView? { catalogueWithdrawalTold ? nil : workspace ?? savedWorkspace ?? savedCopy() }

    /* The copy kept here, opened for reading (`savedWorkspace`); nil without one, under a suspended session, or when it doesn't open. */
    private func savedCopy() -> WorkspaceView? {
        guard refusedCopyGone() else { return nil }
        let key = "workspace:\(session.userId)"
        guard !SessionVerdicts.isOut(session), let data = mirror?.document(key), let kept = try? JSONDecoder().decode(WorkspaceView.self, from: data),
              kept.root != nil, let grant = kept.grant,
              let opened = try? workspaceOpen(userId: session.userId, accountKey: try unlockAccount(), grant: grant.grant) else { return nil }
        savedWorkspaceKey = opened
        savedWorkspace = kept
        return kept
    }

    /* The top folder's id for the screens, from `displayWorkspace`. */
    public func displayRootId() async throws -> String {
        guard let root = try await displayWorkspace().root else { throw notThere("This drive has no root yet.") }
        return root.id
    }

    public func displayWorkspaceId() async throws -> String { try await displayWorkspace().workspaceId }

    /* The server's read of the workspace while only the copy kept here answers for it; the one under way, if any. */
    func confirmWorkspace() -> Task<Void, Never>? {
        guard workspace == nil, savedWorkspace != nil else { return nil }
        if let confirmingWorkspace { return confirmingWorkspace }
        let task = Task {
            _ = try? await self.loadWorkspace()
            self.confirmingWorkspace = nil
        }
        confirmingWorkspace = task
        return task
    }

    /*
     * The server answered for the workspace while the screens drew from the copy kept here. Another drive altogether: the
     * copy's tree answers for nothing, and the catalogue is built again. A key other than the copy's: what didn't open under
     * the old one is tried again, and owed to the next sync's lists, as a rebuild's reopened rows are.
     */
    private func confirmed(_ view: WorkspaceView, key: Data) {
        guard let saved = savedWorkspace else { return }
        let savedKey = savedWorkspaceKey
        savedWorkspace = nil
        savedWorkspaceKey = nil
        guard view.workspaceId.lowercased() == saved.workspaceId.lowercased() else {
            workspaceKeyChanges &+= 1
            feedHasTree = false
            catalogueWhole = false
            beginPhotosAgain()
            if catalogueState == .ready { catalogueState = .idle }
            return
        }
        guard key != savedKey else { return }
        workspaceKeyChanges &+= 1
        let closed = catalogueClosed.keys.filter { $0.workspaceId == view.workspaceId.lowercased() }.map(\.nodeId)
        feedClient?.reopen(ids: closed)
        catalogueOwed.formUnion(closed)
        catalogueOwed.formUnion(closed.compactMap { feedClient?.place(id: $0)?.parent })
    }

    /* The web's ROOT_NAME (packages/drive/src/protocol.ts): what the top folder's sealed metadata says. */
    static let rootName = "Drive"

    /*
     * The top folder of a workspace that has none: a node under the workspace key at a
     * freshly allocated epoch, sealed as the web seals it. The server settles a race
     * between devices and returns the root that won, which is the one adopted.
     */
    func ensureRoot(_ view: WorkspaceView) async throws -> WorkspaceView {
        guard view.root == nil else { return view }
        if let makingRoot { return try await makingRoot.value }
        let task = Task { try await self.makeRoot(view) }
        makingRoot = task
        defer { makingRoot = nil }
        return try await task.value
    }

    private func makeRoot(_ view: WorkspaceView) async throws -> WorkspaceView {
        guard let grant = view.grant, let workspaceKey else { throw DriveAPIError.server(404, "No workspace grant") }
        let epochs = try await api.allocateEpochs(workspaceId: view.workspaceId, count: 1)
        let minted = try mint(.node, in: view.workspaceId)
        let id = minted.id
        let key = try randomBytes(length: 32)
        let parentKeyEpoch = grant.workspaceKeyVersion
        let ctx = NodeKeyContext(workspaceId: view.workspaceId, nodeId: id, parentId: view.workspaceId, parentKeyEpoch: parentKeyEpoch, keyEpoch: epochs.from)
        let wrapped = try nodeWrap(ctx: ctx, parentKey: workspaceKey, nodeKey: key)
        let sealed = try metadataSeal(
            ctx: MetadataContext(workspaceId: view.workspaceId, nodeId: id, metadataVersion: 1), nodeKey: key,
            metadata: NodeMetadata(name: Self.rootName, mime: nil, size: nil, modified: nil, attributes: [:])
        )
        let signature = try await signMetadata(workspaceId: view.workspaceId, nodeId: id, kind: .folder, version: 1, envelope: sealed)
        let made = try await api.createRoot(workspaceId: view.workspaceId, root: [
            "id": id, "idSeed": minted.seed, "keyEpoch": epochs.from, "parentKeyEpoch": parentKeyEpoch,
            "keyEnvelope": base64urlEncode(bytes: wrapped), "metadataEnvelope": base64urlEncode(bytes: sealed),
            "metadataSignature": signature,
        ])
        return WorkspaceView(workspaceId: view.workspaceId, changeSeq: view.changeSeq, grant: view.grant, root: made.root)
    }

    public func rootId() async throws -> String {
        guard let root = try await loadWorkspace().root else { throw notThere("This drive has no root yet.") }
        return root.id
    }

    public func workspaceId() async throws -> String { try await loadWorkspace().workspaceId }

    func workspaceKeyData() -> Data? { workspaceKey }

    /* The key the screens read with: the server's, or the copy kept here until the server answers. Never for sealing. */
    func displayKeyData() -> Data? { workspace == nil ? savedWorkspaceKey : workspaceKey }

    /* Tests: a workspace already opened, without the account key from this device's keychain. */
    func adopt(workspace view: WorkspaceView, key: Data) {
        workspace = view
        workspaceKey = key
    }
    /* Tests: the same drive as only the copy kept here has it, with the server still to be asked. */
    func adoptAsSaved() { (savedWorkspace, savedWorkspaceKey, workspace) = (workspace, workspaceKey, nil) }

    /*
     * The identity's private keys, opened once under the account key. An identity served as
     * current with a lower key version than this device has opened is refused: those are keys
     * the account replaced, and a server handing them back wants them used again. So is a
     * version 1 identity once this device has opened version 2 (see `IdentityMarks`).
     *
     * A version 1 identity is upgraded here, before anything is signed with it
     * (docs/identity-pq-design.md 2): the core adds an ML-DSA key (re-opening the wrapped seed
     * and refusing one that does not open) and signs the keys statement; the server stores it
     * in place, and a device that lost the race to another (409) opens the one stored.
     */
    func identityKeys() async throws -> IdentityKeys {
        while true {
            try standing()
            if let identity { return identity }
            let generation = identityGeneration
            let task: Task<IdentityKeys, Error>
            if let openingIdentity {
                task = openingIdentity
            } else {
                task = BackupTurn.apart { Task { try await self.openIdentity(generation: generation) } }
                openingIdentity = task
            }
            let result = await task.result
            if openingIdentity == task { openingIdentity = nil }
            // Forgotten while it opened (a succession, another device's): what it read may be the replaced identity.
            guard generation == identityGeneration else { continue }
            return try result.get()
        }
    }

    /*
     * Forgets the identity in use and the earlier ones, and invalidates an open already under
     * way: on the actor, where opening and caching happen, so an open that read the identity
     * before it was replaced never caches it again.
     */
    func forgetIdentity() {
        identityGeneration &+= 1
        openingIdentity = nil
        identity = nil
        identityEnvelope = nil
        earlierIdentities = nil
        unopenedIdentities = []
        forgetSigners()
    }

    private func openIdentity(generation: UInt64) async throws -> IdentityKeys {
        let marks = RollbackMarkStore.shared(session: session.token)
        let accountKey = try unlockAccount()
        var envelope = try await Auth.identity(as: session)
        let seen = try await marks.read(userId: session.userId, keys: marksKeys())
        try IdentityMarks.check(seen, keyVersion: envelope.keyVersion, identityVersion: envelope.version)
        var keys = try ownIdentityOpen(userId: session.userId, accountKey: accountKey, envelope: envelope)
        if keys.identityVersion == 1 {
            let upgraded = try identityUpgrade(userId: session.userId, accountKey: accountKey, envelope: envelope)
            do {
                envelope = try await Auth.upgradeIdentity(upgraded, as: session)
            } catch AuthError.conflict {
                // Another device upgraded first: open the identity it stored, never a second ML-DSA key.
                envelope = try await Auth.identity(as: session)
            }
            keys = try ownIdentityOpen(userId: session.userId, accountKey: accountKey, envelope: envelope)
        }
        guard keys.identityVersion >= 2, keys.mlDsaPublicKey != nil, keys.kemPublicKey != nil else {
            throw AuthError.message("Your keys couldn’t be upgraded. Try again.")
        }
        // The stored identity must still be the one this device has used: same keys, version not lowered. Read
        // again, since the upgrade waited on the server while another process could raise a mark.
        try IdentityMarks.check(try await marks.read(userId: session.userId, keys: marksKeys()), keyVersion: keys.keyVersion, identityVersion: keys.identityVersion)
        // Kept before the identity is: one whose mark could not be kept is not taken. A settings mark an
        // earlier version kept under this identity's key becomes the account's in the same write.
        let kept = try await marks.raise(
            userId: session.userId,
            to: RollbackMarks(settings: 0, settingsDocument: false, identity: keys.keyVersion, identityVersion: UInt64(keys.identityVersion)),
            encryptionPublicKeys: [keys.encryptionPublicKey],
            keys: marksKeys()
        )
        // And against what the write found, for a mark raised between that read and this write.
        try IdentityMarks.check(kept, keyVersion: keys.keyVersion, identityVersion: keys.identityVersion)
        // Replaced while this opened: the caller opens again rather than cache what this read.
        guard generation == identityGeneration else { return keys }
        identity = keys
        identityEnvelope = envelope
        identityCheckedAt = Date()
        return keys
    }

    /* Opens (and on the first unlock after the post-quantum release, upgrades) the identity, before anything is written. */
    public func prepareIdentity() async throws {
        _ = try await identityKeys()
    }

    /* Tests: the account key, without this device's keychain. */
    func adopt(accountKey key: Data) { accountKey = key }

    /* Tests: an identity already opened, without the account key from this device's keychain. `earlier` nil: asked of the server. */
    func adopt(identity keys: IdentityKeys, earlier: [IdentityKeys]? = [], envelope: IdentityEnvelope? = nil) {
        identity = keys
        identityEnvelope = envelope
        identityCheckedAt = Date()
        earlierIdentities = earlier
        forgetSigners()
    }

    /*
     * The 24 words again, for someone the phone has just checked (PhraseCheck): this vault's account's, whoever is
     * signed in by now.
     */
    public func recoveryPhrase(_: PhrasePass) async throws -> OwnPhrase {
        let (envelope, confirmed) = try await Auth.recoveryKey(as: session)
        let phrase = try HushOSCore.recoveryPhrase(userId: session.userId, accountKey: try unlockAccount(), envelope: envelope)
        return OwnPhrase(phrase: phrase, version: envelope.recoveryVersion, confirmed: confirmed, session: session)
    }

    /* Returns when `typed` is the password of the account `recoveryPhrase` reads, whoever is signed in by now; a wrong one throws. */
    public func checkPassword(_ typed: String) async throws { try await Devices.checkPassword(typed, as: session) }

    /* The workspace a node lives in: a share's subtree belongs to the granter's. */
    public func workspaceId(of nodeId: String) async throws -> String {
        // An id a family row shared with another workspace's: never guessed (the own drive would answer).
        if opened.isAmbiguous(nodeId) { throw IdCollision() }
        if let known = opened[nodeId] { return known.node.workspaceId }
        if let hinted = workspaceHints[nodeId] { return hinted }
        return try await loadWorkspace().workspaceId
    }

    /* What the own drive's top folder opens under now (`parentKey`): the saved copy's key until the server answered, then its. */
    var topParentKey: Data? { workspace == nil ? savedWorkspaceKey : workspaceKey }

    /* `at`: the parent epoch asked for (a node's envelope from before a key change); the one the node is wrapped under now otherwise. */
    func parentKey(for node: NodeView, at epoch: UInt64? = nil) throws -> Data {
        let parentEpoch = epoch ?? node.parentKeyEpoch
        // A family folder's keys come from the area ledger alone (see `open`): never under a key cached here.
        if isFamilyWorkspace(node.workspaceId) {
            throw DriveAPIError.server(DriveAPIError.own, FamilyWords.openAgain)
        }
        let parentId = node.parentId ?? node.workspaceId
        if parentId == node.workspaceId {
            // The workspace key is this account's own: it opens only its own top folder.
            // The saved copy's key only while it draws the catalogue: once the server answered, its key alone.
            guard let key = workspace == nil ? savedWorkspaceKey : workspaceKey,
                  node.workspaceId.lowercased() == shownWorkspace?.workspaceId.lowercased() else {
                throw notOpened("Workspace not opened")
            }
            return key
        }
        // The parent in the node's own workspace, exactly: never a same-id node of another.
        let parent = NodeRef(workspaceId: node.workspaceId, nodeId: parentId)
        // A rotation here re-keyed the parent and hasn't reached this child: it is still wrapped under the previous key.
        if let kept = rotatedKeys[parent], kept.epoch != parentEpoch, kept.previousEpoch == parentEpoch {
            return kept.previousKey
        }
        guard let key = nodeKeys[parent] else {
            throw notOpened("Open the containing folder first.")
        }
        return key
    }

    /*
     * Opens one node under its parent's key (the workspace key at the root); parents first. A
     * node in a family folder opens only through the area ledger, which holds what its path is
     * rooted at and refuses a top level whose key is not the one the member list committed to.
     */
    @discardableResult
    public func open(_ node: NodeView) throws -> Opened { try open(node, replacing: false) }

    /*
     * `replacing`: a row of the own drive or a share served differently from the one held (a page of
     * a listing, openFromPage) opens afresh; otherwise the held one answers. What is held is replaced
     * only at the end, once the new row and its key have opened: a row that doesn't open leaves it.
     */
    func open(_ node: NodeView, replacing: Bool) throws -> Opened {
        let family = isFamilyWorkspace(node.workspaceId)
        // A family folder row served differently (a walk re-keyed it, its root moved to the next key) opens through the ledger
        // again, so what the ledger holds of its path is what the server serves now, never what this process saw first.
        // An older answer arriving after a newer one (listings out of order) keeps the newer row and key.
        // A family folder's row is answered from the cache only when its area ledger opened it: one a share mount left there
        // goes, with its key, and the ledger is asked.
        let trusted = !family || ledgerOpened.contains(node.ref)
        if let done = opened[node.ref], trusted, done.node == node || node.isOlder(than: done.node) || (!family && !replacing) { return done }
        if family, !trusted {
            opened[node.ref] = nil
            nodeKeys[node.ref] = nil
        }
        try node.checkEnvelopeSuite()
        try admitId(node, family: family)
        let key: Data
        if family {
            // A family shown differently or refused since: the ledger holds its keys back until it is accepted again.
            key = try openByLedger(node)
        } else {
            let ctx = NodeKeyContext(
                workspaceId: node.workspaceId, nodeId: node.id, parentId: node.parentId ?? node.workspaceId,
                parentKeyEpoch: node.parentKeyEpoch, keyEpoch: node.keyEpoch
            )
            key = try nodeOpen(ctx: ctx, parentKey: try parentKey(for: node), keyEnvelope: try base64urlDecode(value: node.keyEnvelope))
        }
        let metadata = try metadataOpen(
            ctx: MetadataContext(workspaceId: node.workspaceId, nodeId: node.id, metadataVersion: node.metadataVersion),
            nodeKey: key, envelope: try base64urlDecode(value: node.metadataEnvelope)
        )
        // Checked again where it is kept: nothing newer is ever replaced by an older row or its key.
        if let held = opened[node.ref], node.isOlder(than: held.node) { return held }
        nodeKeys[node.ref] = key
        if !family { keepPreviousKey(of: node, key: key) }
        let result = Opened(node: node, metadata: metadata, nodeKey: key)
        opened[node.ref] = result
        if family { ledgerOpened.insert(node.ref) } else { ledgerOpened.remove(node.ref) }
        catalogueClosed[node.ref] = nil
        removedRows.remove(node.ref)
        return result
    }

    /*
     * A folder inside a share its owner's key change has reached, and what it holds hasn't been yet: the key before, served
     * beside the new one, is kept for its children (as the share's root's is, openReceived). So is one of this account's own
     * drive, which a change stopped by the app's end needs to go on; one still held from this run (Vault+Rotation) stays.
     * One that doesn't open keeps nothing.
     */
    func keepPreviousKey(of node: NodeView, key: Data) {
        guard node.isFolder else { return }
        if node.workspaceId.lowercased() == workspace?.workspaceId.lowercased() {
            if rotatedKeys[node.ref]?.epoch == node.keyEpoch { return }
        } else {
            rotatedKeys[node.ref] = nil
        }
        guard let envelope = node.prevKeyEnvelope.flatMap({ try? base64urlDecode(value: $0) }), let epoch = node.prevKeyEpoch,
              let parentEpoch = node.prevParentKeyEpoch, let parentId = node.parentId else { return }
        guard let under = try? parentKey(for: node, at: parentEpoch),
              let previous = try? nodeOpen(ctx: NodeKeyContext(workspaceId: node.workspaceId, nodeId: node.id, parentId: parentId, parentKeyEpoch: parentEpoch, keyEpoch: epoch),
                                           parentKey: under, keyEnvelope: envelope), previous != key else { return }
        rotatedKeys[node.ref] = RotatedKey(root: node.id, epoch: node.keyEpoch, previousEpoch: epoch, previousKey: previous)
    }

    #if DEBUG
    /* Tests only: a row and key held as anything but the ledger would leave them (a share mount, before mounts were refused). */
    func holdUnchecked(_ row: Opened, key: Data) {
        opened[row.ref] = row
        nodeKeys[row.ref] = key
        ledgerOpened.remove(row.ref)
    }
    #endif

    /* A row held for a family folder's item only when its ledger opened it; any other row (and the own drive's, a share's) as held. */
    func trustedRow(_ ref: NodeRef) -> Opened? {
        // Over, nothing is handed out in the moment before it is let go of (`letGo`).
        guard !isOver, let row = opened[ref] else { return nil }
        return !isFamilyWorkspace(ref.workspaceId) || ledgerOpened.contains(ref) ? row : nil
    }

    /*
     * Whether a received share may be mounted here: never into a family folder (proven by route 25
     * and its id, or one this session let go of), whose items open only through its area ledger and
     * never under a key a share hands over, nor into one a member list named while that family's
     * guard is still owed. A member list's word alone outlasts nothing: once that guard is stored, a
     * share it named mounts as any other. A share refresh can't refill a family a fork cleared.
     */
    func admitShare(_ share: SharedWithMeView) throws {
        let target = share.workspaceId.lowercased()
        if isFamilyWorkspace(target) || letGoWorkspaces.contains(target) || heldUnderOwedGuard(target) {
            throw FamilyFailure(message: FamilyWords.couldntCheckKeys)
        }
    }

    /*
     * A listing's page, parents first: its ancestors, then the folder, then the children, each taken
     * from the page when it is newer than the row held (or the ordering ties and they differ), so a
     * folder its owner re-keyed opens its children under its new key in the same listing.
     *
     * Each child is opened by itself, and one whose own row doesn't open (`Damage`) comes back with
     * why, never as the folder's failure. A row this process held from before stays as it was.
     * A folder that can't open because one above it doesn't fails with that one's reason.
     */
    @discardableResult
    func openChain(_ listing: Listing) throws -> [NodeRef: ClosedRow] {
        // Above a share's root the keys are the granter's; those ancestors stay closed.
        var above: Error?
        for ancestor in listing.ancestors {
            do { try openFromPage(ancestor) } catch where Damage.explains(error) { above = above ?? error } catch {}
        }
        do { try openFromPage(listing.folder) } catch { throw error is IdCollision ? error : above ?? error }
        var closed: [NodeRef: ClosedRow] = [:]
        // A family row sharing another workspace's id is left out of the listing alone (admitId), never the whole folder.
        for child in listing.children {
            do { try openFromPage(child) } catch is IdCollision { continue } catch where Damage.explains(error) {
                if opened[child.ref] == nil { closed[child.ref] = ClosedRow(node: child, error: error) }
            }
        }
        return closed
    }

    /* A listed row that didn't open, and why. */
    struct ClosedRow: Sendable {
        let node: NodeView
        let error: any Error
    }

    /* A folder's listing, whole, with the children whose rows didn't open here. */
    struct OpenedListing: Sendable {
        let listing: Listing
        /* The folder itself as the last page served it. */
        let folder: NodeView
        let closed: [NodeRef: ClosedRow]
    }

    /*
     * `folderId` and the folders above it, and nothing of what it holds: what a key change of one item
     * wraps under. The first page of its listing carries them; its children are neither opened nor waited for.
     */
    func openFolderChain(_ folderId: String, in workspaceId: String) async throws {
        let page = try await api.children(of: folderId, workspaceId: workspaceId, after: nil)
        let chain = Listing(folder: page.folder, ancestors: page.ancestors, children: [], nextCursor: nil)
        try openChain(chain)
        remember(chain)
    }

    /*
     * The same for a key change, which needs the folders' keys and not their names: the rows, the outermost first, whether or not
     * each opened whole, down to the first in a later format: what is below it takes no key from here.
     */
    func openWalkChain(_ folderId: String, in workspaceId: String) async throws -> [NodeView] {
        let page = try await api.children(of: folderId, workspaceId: workspaceId, after: nil)
        let chain = Listing(folder: page.folder, ancestors: page.ancestors, children: [], nextCursor: nil)
        do {
            try openChain(chain)
            remember(chain)
        } catch where Damage.explains(error) {}
        return Array((page.ancestors + [page.folder]).prefix { (try? $0.checkEnvelopeSuite()) != nil })
    }

    /*
     * A row from a listing's page: a family row as open has it; a row of the own drive or a share
     * replaces the one held when the page's is newer, or the ordering ties and they differ (a
     * share's rows carry no change order; the latest listing is trusted). A page row that doesn't
     * open (a re-key this page can't follow, a later envelope format, a share root whose parent is
     * the granter's) leaves the held row as it was.
     */
    @discardableResult
    func openFromPage(_ node: NodeView) throws -> Opened {
        guard let held = opened[node.ref], !isFamilyWorkspace(node.workspaceId) else { return try open(node) }
        if held.node == node || node.isOlder(than: held.node) { return held }
        do { return try open(node, replacing: true) } catch is IdCollision { throw IdCollision() } catch { return held }
    }

    /*
     * A family row never shares its id with a row of another workspace held here (the own drive's,
     * a share's, another family's): most of the app and every write name items by id alone, which
     * would then answer with the other row (the own drive's first). When one would, the row
     * arriving second is refused (IdCollision), a family row or not, so an id on the phone belongs
     * to one side only and the screens' id-keyed state can't mix them; and the id is marked so no
     * id-only lookup answers for it again this session, even after the held side is forgotten.
     */
    func admitId(_ node: NodeView, family: Bool) throws {
        let others = opened.workspaces(holding: node.id).union(nodeKeys.workspaces(holding: node.id)).subtracting([node.workspaceId.lowercased()])
        let involvesFamily = family || others.contains { isFamilyWorkspace($0) }
        guard involvesFamily, !others.isEmpty || opened.isAmbiguous(node.id) else { return }
        opened.markAmbiguous(node.id)
        nodeKeys.markAmbiguous(node.id)
        // A row already held under exactly this workspace stays as it was (a family row the same id named first).
        if !others.isEmpty || family { throw IdCollision() }
    }

    public func item(_ id: String) -> Opened? { opened.ref(for: id).flatMap(trustedRow) }
    /* Exactly this row, in its own workspace: never another workspace's row with the same id, nor a family's not from its ledger. */
    public func item(_ ref: NodeRef) -> Opened? { trustedRow(ref) }

    /* The same for whoever takes nil for "not there": once the session is over it's an error. Asked after the look, as the end can come within it. */
    public func heldItem(_ id: String) throws -> Opened? {
        let held = item(id)
        try standing()
        return held
    }
    public func nodeKey(_ id: String) -> Data? { isOver ? nil : nodeKeys[id] }
    /* The key of exactly this item, in its own workspace. */
    func nodeKey(of item: Opened) -> Data? { isOver ? nil : nodeKeys[item.ref] }

    /*
     * A node the server just returned, opened with a key this process already holds, for a
     * write into `workspaceId` (the parent's): a reply naming another workspace is refused,
     * or a key made for one drive would be filed under the other.
     */
    func adopt(_ node: NodeView, nodeKey key: Data, metadata: NodeMetadata, in workspaceId: String, fromShare: Bool = false) throws -> Opened {
        guard node.workspaceId.lowercased() == workspaceId.lowercased() else {
            throw DriveAPIError.server(DriveAPIError.own, "HushOS answered for a different drive.")
        }
        try node.checkEnvelopeSuite()
        try admitId(node, family: isFamilyWorkspace(node.workspaceId))
        // Never over a newer row a family's ledger opened (a late answer's older row).
        if ledgerOpened.contains(node.ref), let held = opened[node.ref], node.isOlder(than: held.node) { return held }
        if isFamilyWorkspace(node.workspaceId) {
            // A share's row is never kept in a family folder (its folder proven meanwhile: admitShare, checked again by the mount
            // with nothing awaited since), and never answered as the ledger's.
            if fromShare { throw FamilyFailure(message: FamilyWords.couldntCheckKeys) }
            // A write's answer is kept as the ledger's only under the key the ledger holds for it now: one sealed under a share's
            // or this account's key while its folder was proven a family's isn't kept (the ledger opens it when listed). Nor is one
            // whose folder was let go of since the write began, though the ledger may hold its keys still.
            guard writeStands(node.workspaceId), areaLedger.nodeKey(workspaceId: node.workspaceId, nodeId: node.id)?.key == key else {
                return Opened(node: node, metadata: metadata, nodeKey: key)
            }
            ledgerOpened.insert(node.ref)
        } else {
            ledgerOpened.remove(node.ref)
            // The answer is the row as the server has it now, which another device may have re-keyed since this write read its
            // key. That key is never filed as the new row's: the next write would seal under it and name it as the new one.
            // What is held stays, until a listing or the feed brings the row and its key.
            guard node.opens(under: key) else { return Opened(node: node, metadata: metadata, nodeKey: nil) }
        }
        nodeKeys[node.ref] = key
        let result = Opened(node: node, metadata: metadata, nodeKey: key)
        opened[node.ref] = result
        catalogueClosed[node.ref] = nil
        removedRows.remove(node.ref)
        if let parent = node.parentId { rememberParent(node.id, parent: parent) }
        /*
         * A write the server answered (a move, a copy, a new folder) is in the catalogue's lists now, under its new parent and
         * out of its old one: waiting for the feed left a moved item listed in the folder it left.
         */
        noteWrite(node)
        return result
    }

    /* Drops a row to be read again: no verdict on whether it still exists. */
    public func forget(_ id: String) {
        opened.remove(id: id)
    }

    /*
     * Drops a row the server confirmed gone, and marks it so (`removedRows`): exactly that workspace's row,
     * never another workspace's row under the same id (a share's node id is the server's to pick).
     */
    /*
     * How a write took a row out of the catalogue's lists, until the feed says more: in the trash with what is under it, gone
     * with what is under it, or carried into the trash inside a folder trashed with it (which stands for it).
     */
    enum Hiding { case trashed, gone, withFolder }

    func remove(_ ref: NodeRef, as hiding: Hiding = .gone) {
        removedRows.insert(ref)
        opened[ref] = nil
        catalogueClosed[ref] = nil
        hideWrite(ref, as: hiding)
    }

    /* `remove` by id: in `workspaceId` when known, else the workspace this process holds the id in (its own first). */
    func remove(_ id: String, in workspaceId: String? = nil, as hiding: Hiding = .gone) {
        guard let ref = workspaceId.map({ NodeRef(workspaceId: $0, nodeId: id) }) ?? opened.ref(for: id)
                ?? workspace.map({ NodeRef(workspaceId: $0.workspaceId, nodeId: id) }) else { return }
        remove(ref, as: hiding)
    }

    /*
     * Where a row stands now, for Info beside the list (InfoFollow): live with its current record;
     * held but not live (trashed, or a trashed folder above it in its own workspace); removed (it, or
     * a folder above it, confirmed gone); or absent (dropped to be read again, or never opened here).
     */
    /* `standing` for many rows in one turn of the actor. */
    public func standings(of refs: [NodeRef]) -> [NodeRef: RowStanding] {
        Dictionary(refs.map { ($0, standing(of: $0)) }, uniquingKeysWith: { first, _ in first })
    }

    public func standing(of ref: NodeRef) -> RowStanding {
        // The own drive's, once its catalogue is built: the crate's tree says, never a walk of rows held here.
        if let answer = catalogueStanding(of: ref) { return answer }
        if removedRows.contains(ref) { return .removed }
        guard let row = opened[ref] else { return .absent }
        var cursor = row
        for _ in 0 ..< 256 {
            if cursor.node.trashedAt != nil { return .held }
            switch nearest(cursor.node.parentId, in: ref.workspaceId) {
            case .held(let folder): cursor = folder
            case .trashed: return .held
            case .gone: return .removed
            case .unknown: return .live(row)
            }
        }
        return .live(row)
    }

    /*
     * Which of `items` are one of `roots` (what the server just listed as shared with this account) or in one, by the rows
     * held here, and which root that is. One whose folders aren't known here isn't among them.
     */
    public func holders(_ roots: Set<NodeRef>, of items: Set<NodeRef>) -> [NodeRef: NodeRef] {
        var found: [NodeRef: NodeRef] = [:]
        for item in items {
            var cursor = item
            for _ in 0 ..< 256 {
                if roots.contains(cursor) { found[item] = cursor; break }
                guard let above = opened[cursor]?.node.parentId else { break }
                cursor = NodeRef(workspaceId: item.workspaceId, nodeId: above)
            }
        }
        return found
    }

    /* What `item`, being opened, is open through: the one of `listed` that holds it, or the highest folder known here where none is known to. */
    public func openedThrough(_ item: NodeRef, listed: Set<NodeRef>) -> NodeRef {
        if let share = holders(listed, of: [item])[item] { return share }
        var top = item
        for _ in 0 ..< 256 {
            guard let above = opened[top]?.node.parentId, case let folder = NodeRef(workspaceId: item.workspaceId, nodeId: above), opened[folder] != nil else { break }
            top = folder
        }
        return top
    }

    public func within(_ roots: Set<NodeRef>, _ items: Set<NodeRef>) -> Set<NodeRef> { Set(holders(roots, of: items).keys) }

    enum NearestFolder { case held(Opened), trashed, gone, unknown }

    /*
     * This folder, or the nearest one above it, that this process holds; `gone` when one is confirmed gone on the way,
     * `trashed` when one that doesn't open here is in the trash. `unknown` is no verdict: past the top, above a share's root,
     * or a folder not held here (the own drive's are the catalogue's to answer, `catalogueStanding`).
     */
    func nearest(_ folder: String?, in workspaceId: String) -> NearestFolder {
        var above = folder
        for _ in 0 ..< 256 {
            guard let id = above else { return .unknown }
            let ref = NodeRef(workspaceId: workspaceId, nodeId: id)
            if removedRows.contains(ref) { return .gone }
            if let held = opened[ref] { return .held(held) }
            if catalogueClosed[ref]?.trashedAt != nil { return .trashed }
            above = nil
        }
        return .unknown
    }

    /* Fetches a folder's listing, opening every key along the way; all pages. */
    /*
     * `workspace`: the folder's workspace when the caller knows it (a family's or a share's folder
     * this vault hasn't opened yet): asked there, never where an unknown id is looked for (the own
     * drive). Without it, the workspace of the row held, a hint, or the own drive.
     */
    public func listChildren(of folderId: String, in workspace: String? = nil) async throws -> Listing {
        try await openListing(of: folderId, in: workspace).listing
    }

    /* The same, with the children that didn't open here: the listing names them, and whoever reads it must not take them for gone. `sought`: the item it is asked for. */
    func openListing(of folderId: String, in workspace: String? = nil, for sought: String? = nil) async throws -> OpenedListing {
        try refuseEndedSession()
        let workspaceId: String
        if let workspace { workspaceId = workspace } else { workspaceId = try await self.workspaceId(of: folderId) }
        var after: String? = nil
        var all: [NodeView] = []
        var closed: [NodeRef: ClosedRow] = [:]
        var first: Listing? = nil
        var last: NodeView? = nil
        repeat {
            try refuseEndedSession()
            // A no closes a family folder on screen, so only HushOS's is one there.
            let page = try await api.children(of: folderId, workspaceId: workspaceId, after: after, worded: isFamilyWorkspace(workspaceId))
            if let afterListingPage { await afterListingPage() }
            // Out while the page was on its way: nothing of it is opened or indexed.
            try refuseEndedSession()
            closed.merge(try openChain(page)) { _, latest in latest }
            remember(page)
            all.append(contentsOf: page.children)
            first = first ?? page
            last = page.folder
            after = page.nextCursor
        } while after != nil
        guard let base = first, let last else { throw notThere("This folder no longer exists.") }
        if let sought = sought?.lowercased(), !([base.folder] + base.ancestors + all).contains(where: { $0.id.lowercased() == sought }) {
            try await missing(sought, from: folderId, in: workspaceId)
        }
        return OpenedListing(listing: Listing(folder: base.folder, ancestors: base.ancestors, children: all, nextCursor: nil), folder: last, closed: closed)
    }

    /* Looked for in the server's list of its folder and not there, which no row says. Not where that was the wrong place to look: the app has it in another folder since. */
    func missing(_ id: String, from folderId: String, in workspaceId: String) async throws {
        guard mirror?.chain(workspaceId, id)?.first.map({ $0.parentId?.lowercased() == folderId.lowercased() }) ?? true else { return }
        try await api.ear.missing(id, in: workspaceId)
    }

    /* A folder's children, opened and sorted folders first; `workspace` as listChildren's. */
    public func children(of folderId: String, in workspace: String? = nil) async throws -> [Opened] {
        try await contents(of: folderId, in: workspace).items
    }

    /* The same with the children that don't open here, for a screen to show and for a walk to say it left out. */
    /* `held`: folders made here that the caller holds for this listing, each said where it stands, in the same turn as the rows. */
    public func contents(of folderId: String, in workspace: String? = nil, holding held: [NodeRef] = []) async throws -> FolderContents {
        // The catalogue (the own drive's) answers first when it can, so a folder draws before the server is asked. Not even the
        // workspace is asked for under a session that is out.
        try refuseEndedSession()
        let own = workspace == nil ? true : workspace?.lowercased() == (try await displayWorkspace()).workspaceId.lowercased()
        if own, let fast = catalogueChildren(of: folderId) { return FolderContents(items: fast, unreadable: catalogueUnreadable(of: folderId), held: standings(of: held)) }
        let found = try await openListing(of: folderId, in: workspace)
        let listing = found.listing
        let folder = listing.folder.id.lowercased()
        // The page already replaced every row it holds newer (openChain): a received share's rows get no feed, so a file
        // moved on another device is taken from its new folder's listing.
        let items = listing.children.compactMap { row -> Opened? in
            guard let held = opened[row.ref] else { return nil }
            // The row held is newer than this listing's (another listing, after a move, opened it first): shown here only
            // while it is still in this folder, so a moved file shows in its new folder alone.
            if row.isOlder(than: held.node) { return held.node.parentId?.lowercased() == folder ? held : nil }
            return held
        }.sorted(by: Opened.byName)
        // One opened since (another listing's newer row of it) is an item, not a row that doesn't open.
        // Only the folder's own drive's: moved to the Trash by its id, one naming another drive would be taken there.
        let unreadable = found.closed.values.filter { opened[$0.node.ref] == nil && $0.node.trashedAt == nil && $0.node.ref.workspaceId == listing.folder.ref.workspaceId }
            .map { UnreadableItem($0.node, opensNowhere: opensNowhere($0.node)) }
        return FolderContents(items: items, unreadable: unreadable.sorted(by: UnreadableItem.inOrder), held: standings(of: held))
    }

    /* A node this process has not opened yet: listing the folder it was last seen in opens it and everything above. */
    /*
     * For the own drive's feed: a node as the folder it was last seen in lists it now. `listed` is false
     * when that listing doesn't name it (moved or trashed since), which is no verdict on the node. Named
     * and without a row, the node's own envelope is what didn't open: its siblings' decide nothing about it.
     */
    func listedNow(_ nodeId: String) async throws -> (row: Opened?, listed: Bool) {
        try standing()
        if let done = opened[nodeId] { return (done, true) }
        let workspace = try await loadWorkspace()
        let listing: Listing
        if let root = workspace.root, root.id == nodeId {
            listing = try await listChildren(of: root.id)
        } else if let parent = lastSeen(nodeId) {
            listing = try await openListing(of: parent, for: nodeId).listing
        } else {
            throw notOpened("Open this item again, then try again.")
        }
        let listed = ([listing.folder] + listing.ancestors + listing.children).contains { $0.id == nodeId }
        return (opened[nodeId], listed)
    }

    public func resolve(_ nodeId: String) async throws -> Opened {
        try standing()
        if let done = opened[nodeId] { return done }
        let workspace = try await loadWorkspace()
        let found: OpenedListing
        if let root = workspace.root, root.id == nodeId {
            found = try await openListing(of: root.id)
        } else if let parent = lastSeen(nodeId) {
            found = try await openListing(of: parent, for: nodeId)
        } else {
            throw notOpened("Open this item again, then try again.")
        }
        // There, and its own row doesn't open: said as that, never as gone (a keep or the Files app would let go of it).
        if opened[nodeId] == nil, let closed = found.closed.first(where: { $0.key.nodeId == nodeId.lowercased() }) { throw closed.value.error }
        guard let done = opened[nodeId] else { throw notThere("This item no longer exists.") }
        return done
    }

    /*
     * The folder of this id in `drive`, whatever else here has it: the row held, else as the server gives the folder itself (the
     * one an item was last seen in says no drive). `resolve` where nobody could say the drive.
     */
    func resolve(_ folderId: String, in drive: String?) async throws -> Opened {
        guard let drive else { return try await resolve(folderId) }
        try standing()
        let ref = NodeRef(workspaceId: drive, nodeId: folderId)
        if let held = opened[ref] { return held }
        _ = try await loadWorkspace()
        try await openFolderChain(folderId, in: drive)
        guard let found = opened[ref] else { throw notThere("This folder no longer exists.") }
        return found
    }

    /* The content key and sizes of a file's version (the current one by default). */
    public func openVersion(_ item: Opened, version: VersionListView? = nil) throws -> OpenedVersion {
        try standing()
        // A family's file decrypts only under the key its area ledger opened, never one a share mount left: refused first.
        if isFamilyWorkspace(item.node.workspaceId), !ledgerOpened.contains(item.ref) { throw FamilyFailure(message: FamilyWords.couldntCheckKeys) }
        guard let nodeKey = nodeKeys[item.ref] else { throw notOpened() }
        let id: String, objectId: String, envelope: String, suite: UInt32, nonce: String, rowSize: String?
        if let version {
            (id, objectId, envelope, suite, nonce, rowSize) = (version.id, version.objectId, version.contentKeyEnvelope, version.contentSuite, version.contentNonce, version.plaintextSize)
        } else if let current = item.node.currentVersion {
            (id, objectId, envelope, suite, nonce, rowSize) = (current.id, current.objectId, current.contentKeyEnvelope, current.contentSuite, current.contentNonce, current.plaintextSize)
        } else {
            throw DriveAPIError.notFound("This file has no content yet.")
        }
        let opened = try Damage.ofRow {
            // One under a past key opens with that, which the file's present key holds.
            if let version, version.pastKey != nil, let content = version.content(of: item.node, under: nodeKey) { return content }
            return try HushOSCore.versionOpen(
                ctx: VersionContext(workspaceId: item.node.workspaceId, nodeId: item.node.id, versionId: id, objectId: objectId),
                suite: suite, nodeKey: nodeKey, envelope: try base64urlDecode(value: envelope), rowSize: rowSize.flatMap { UInt64($0) }
            )
        }
        let content = Content(
            workspaceId: item.node.workspaceId, objectId: objectId, suite: suite, key: opened.key,
            nonce: try base64urlDecode(value: nonce), plaintextSize: opened.plaintextSize, thumbnailBytes: opened.thumbnailBytes
        )
        return OpenedVersion(content: content, versionId: id)
    }

    /* Downloads and decrypts a file's version to `destination`, chunk by chunk. */
    /*
     * The current version of `item`, at the path `destination` names for a row (made under its
     * gate by the caller). When the row held here is newer than `item` (the vault learned a newer
     * version while the screen showed the older), the copy is made once more for that row, so the
     * newer content shows instead of a refusal on every Try again. Returns the row the copy is of.
     * A held row older than `item`, or a second mismatch, is the refusal (VersionChanged). Rows are
     * looked up by workspace and id, never by id alone (which answers with the own drive's row
     * first), a personal file's as much as a family one's. A row held older by the ordering counters
     * is never taken; when they don't decide (a received share's rows carry no change order, and
     * restoring an earlier version moves neither key epoch nor metadata version), the row held is
     * the one the latest listing returned, and it is trusted.
     */
    /*
     * A row of another workspace this vault doesn't hold (a family's or a share's file still on
     * screen from the session's last vault, the same account signed in again): its folder is listed
     * under this vault first, in the row's own workspace (never the own drive, where an unknown
     * folder is looked for), so a copy of it finds its row rather than failing until some listing
     * lands. The listing brings the folders above it, top first, and opens them on the way down (a
     * family's through its ledger), so a folder this vault never opened is no obstacle. Nothing for
     * a row held, the own drive's (found by id), or one with no folder. The listing refuses as any
     * would, a family not checked again yet included.
     */
    public func holdForCopy(_ item: Opened) async throws {
        guard opened[item.ref] == nil, let parent = item.node.parentId,
              item.ref.workspaceId != (try await loadWorkspace()).workspaceId.lowercased() else { return }
        _ = try await listChildren(of: parent, in: item.node.workspaceId)
    }

    public func downloadCurrent(_ item: Opened, gate: FamilyCopyGate? = nil, to destination: @Sendable (Opened) async throws -> URL,
                                progress: @Sendable (Double) -> Void = { _ in }) async throws -> (item: Opened, file: URL) {
        var item = item
        for attempt in 0 ..< 2 {
            let file = try await destination(item)
            if FileManager.default.fileExists(atPath: file.path) { return (item, file) }
            do {
                try await download(item.id, ref: item.ref, expectedVersionId: item.node.currentVersion?.id, to: file, gate: gate, progress: progress)
                return (item, file)
            } catch is VersionChanged where attempt == 0 {
                guard let held = opened[item.ref], held.node.currentVersion?.id != item.node.currentVersion?.id,
                      !held.node.isOlder(than: item.node) else { throw VersionChanged() }
                item = held
            }
        }
        throw VersionChanged()
    }

    /*
     * `expectedVersionId`: the version the destination's path is named after (the row on screen).
     * The row held here may name another (an older answer kept out, a newer one since): then nothing
     * is written, so a copy's path never holds another version's content.
     */
    /*
     * `ref`: the row's workspace and id, when the caller holds the row. By id alone the own drive's
     * row answers first, so a share's or family folder's row with the same id would download the
     * own file instead; with `ref` only that row is copied, and a row of another workspace is refused.
     */
    public func download(_ nodeId: String, ref: NodeRef? = nil, version: VersionListView? = nil, expectedVersionId: String? = nil, to destination: URL,
                         gate: FamilyCopyGate? = nil, progress: @Sendable (Double) -> Void = { _ in }) async throws {
        _ = try await bring(nodeId, ref: ref, version: version, expectedVersionId: expectedVersionId, to: { _ in destination }, gate: gate, progress: progress)
    }

    /*
     * The same into the file `to` names for the version. `sealed`: the object as the server has it instead, thumbnail and all,
     * each piece opened before it is written, left at the `.part` `to` names for the kept store to look at.
     */
    func bring(_ nodeId: String, ref: NodeRef?, version: VersionListView? = nil, expectedVersionId: String?, sealed: Bool = false, to file: (Content) throws -> URL,
               gate: FamilyCopyGate?, progress: @Sendable (Double) -> Void) async throws -> OpenedVersion {
        // Taken before anything is awaited: a session that ends while the address comes writes nothing.
        let gate = gate ?? copyGate(familyWorkspace: nil)
        let item: Opened
        if let ref, let held = opened[ref] {
            item = held
        } else if let ref, ref.workspaceId != (try await loadWorkspace()).workspaceId.lowercased() {
            // Another workspace's row this vault doesn't hold (a family's not opened yet, a new session's vault before its families
            // are checked again): never looked for in the own drive, which would ask for its folder there. Asked again later.
            throw FamilyFailure(message: FamilyWords.openAgain)
        } else {
            item = try await resolve(nodeId)
        }
        if let ref, item.ref != ref { throw DriveAPIError.server(500, "Open this item again, then try again.") }
        let opened = try openVersion(item, version: version)
        if let expectedVersionId, opened.versionId != expectedVersionId { throw VersionChanged() }
        // Begun as no family's (a share's, maybe): once its folder is proven a family's, nothing more comes down under that key.
        let beganFamily = isFamilyWorkspace(item.node.workspaceId)
        let url = try await api.versionURL(opened.versionId, workspaceId: item.node.workspaceId)
        try await fetch(FileAsked(item: item, opened: opened, address: url.url, family: beganFamily), sealed: sealed, to: file, gate: gate, progress: progress)
        return opened
    }

    /* A file the server was asked for, and what it answered. */
    struct FileAsked: Sendable {
        let item: Opened
        let opened: OpenedVersion
        let address: String
        /* Whether its drive was a family's as it was asked for. */
        let family: Bool
    }

    func fetch(_ asked: FileAsked, sealed: Bool = false, to file: (Content) throws -> URL, gate: FamilyCopyGate, progress: @Sendable (Double) -> Void) async throws {
        let (item, opened, beganFamily) = (asked.item, asked.opened, asked.family)
        guard var objectURL = URL(string: asked.address) else { throw DriveAPIError.server(500, "Bad object URL") }
        // Resumable: a dropped chunk is fetched again, an expired address renewed, and a `.part`
        // an earlier try left is continued from its last whole chunk; it moves into place whole.
        // Every chunk, the padding's too, so the fetches never tell the store where the file ends;
        // the core hands back only the file's bytes (none for a chunk of padding alone).
        let layout = try opened.layout
        let destination = sealed ? try file(opened.content).deletingPathExtension() : try file(opened.content)
        try await Resumable.download(
            to: destination, count: layout.chunkCount, chunkBytes: layout.chunkBytes + (sealed ? layout.tagBytes : 0), size: opened.content.plaintextSize,
            onExpired: { if let fresh = URL(string: (try await api.versionURL(opened.versionId, workspaceId: item.node.workspaceId)).url) { objectURL = fresh } },
            progress: progress, gate: gate, finish: !sealed, held: sealed ? { try KeptStore.pieces($0, opened.content) } : nil
        ) { index in
            #if DEBUG
            if let beforeChunk { await beforeChunk(index) }
            #endif
            if !beganFamily, isFamilyWorkspace(item.node.workspaceId) { throw FamilyFailure(message: FamilyWords.couldntCheckKeys) }
            return try await SealedChunk.fetch(api, objectURL, opened, index, sealed: sealed, gate: gate)
        }
    }

    /*
     * The contents of a file at the version the caller saw, handed over piece by piece to be looked at. Unlike a download's,
     * nothing of them is written anywhere, so nothing can be left on the phone. For no longer than a download would go on: until
     * the session ends or, for a family's file, its folder is let go of. `before` each piece is fetched, and fetched again:
     * throws to stop.
     */
    func readThrough(_ item: Opened, versionId: String, before: @Sendable () throws -> Void = {}, take: @Sendable (Data) throws -> Void) async throws {
        let workspace = item.node.workspaceId
        let beganFamily = isFamilyWorkspace(workspace)
        let gate = copyGate(familyWorkspace: beganFamily ? workspace.lowercased() : nil)
        let opened = try openVersion(item)
        guard opened.versionId == versionId else { throw VersionChanged() }
        guard var url = URL(string: try await api.versionURL(versionId, workspaceId: workspace, certain: true).url) else { throw DriveAPIError.server(500, "Bad object URL") }
        for index in 0 ..< (try opened.layout).chunkCount {
            let piece = try await Resumable.run(onExpired: { if let fresh = URL(string: (try await api.versionURL(versionId, workspaceId: workspace, certain: true)).url) { url = fresh } }) {
                #if DEBUG
                if let beforeChunk { await beforeChunk(index) }
                #endif
                try before()
                let range = try opened.range(index)
                let sealed = try await api.range(url, range)
                // An answer that was cut short doesn't open either, and would pass for a file whose bytes are broken.
                guard UInt64(sealed.count) == range.end - range.start + 1 else { throw DriveAPIError.transport(DriveAPIError.noReply) }
                return try chunkDecrypt(content: opened.content, index: index, ciphertext: sealed)
            }
            // As `download`: not under a share's key once its folder is proven a family's.
            if !beganFamily, isFamilyWorkspace(workspace) { throw FamilyFailure(message: FamilyWords.couldntCheckKeys) }
            try gate.perform { try take(piece) }
        }
    }

    #if DEBUG
    /* Tests only: runs as a write reaches the final gate, before its checks (a family's proof landing mid-write). */
    var beforeGate: (@Sendable (String) async -> Void)?
    func setBeforeGate(_ hook: (@Sendable (String) async -> Void)?) { beforeGate = hook }

    /* Tests only: runs before each chunk of a download is fetched (a family's proof landing mid-download). */
    var beforeChunk: (@Sendable (UInt64) async -> Void)?
    func setBeforeChunk(_ hook: (@Sendable (UInt64) async -> Void)?) { beforeChunk = hook }

    /* Tests only: runs once a file for the Files app is whole, before it is asked for the last time whether it may go there. */
    var beforeHandOver: (@Sendable () async -> Void)?
    func setBeforeHandOver(_ hook: (@Sendable () async -> Void)?) { beforeHandOver = hook }
    #endif

    /*
     * The sealed thumbnail trailer of a file's current version, decrypted; nil when it has none. `turns`: its bytes are fetched
     * and opened in one of these, its address asked for before, together with the others' that wait.
     */
    public func thumbnail(_ nodeId: String, turns: Turns? = nil) async throws -> Data? {
        try await thumbnail(of: try await resolve(nodeId), turns: turns)
    }

    /*
     * The same for a row the caller already holds (a list's), never looked up again: a row a
     * batch just forgot, still on screen for a moment, would otherwise list its folder once more.
     * Its key outlives the forget (`forget` drops only the opened row).
     */
    public func thumbnail(of item: Opened, turns: Turns? = nil) async throws -> Data? {
        guard item.hasThumbnail, item.node.currentVersion != nil else { return nil }
        let opened = try openVersion(item)
        guard opened.content.thumbnailBytes > 0 else { return nil }
        return try await thumbnail(of: item, opened: opened, turns: turns)
    }

    /* A row's small picture if it is kept on this phone; nil where it would have to be fetched. */
    public func keptThumbnail(of item: Opened) throws -> Data? {
        guard item.hasThumbnail, let current = item.node.currentVersion, let kept = mirror?.thumbnails?.sealed(current.id) else { return nil }
        return try? thumbnailDecrypt(content: openVersion(item).content, fetched: kept)
    }

    /* Every page of the trash, opened; items whose parent is also trashed are marked. */
    public func trash() async throws -> [(item: Opened, parentTrashed: Bool)] { try await trashRead().rows }

    private func trashRead() async throws -> (rows: [(item: Opened, parentTrashed: Bool)], unread: [UnreadTrash]) {
        if let fast = catalogueTrash() { return (fast, catalogueUnreadTrash()) }
        try refuseEndedSession()
        let workspace = try await loadWorkspace()
        var after: String? = nil
        var result: [(Opened, Bool)] = []
        var unread: [UnreadTrash] = []
        repeat {
            try refuseEndedSession()
            let from = after
            let page = try await DriveAPIError.ofDrive { try await api.trashListing(workspaceId: workspace.workspaceId, after: from, certain: true) }
            try refuseEndedSession()
            // Another workspace's row is none of this Trash's, whatever the server lists: deleting it from here would delete
            // it there (a family's file, for everyone in it).
            for entry in page.items where ([entry.node] + entry.ancestors).allSatisfy({ $0.workspaceId.lowercased() == workspace.workspaceId.lowercased() }) {
                for ancestor in entry.ancestors { try? open(ancestor) }
                forget(entry.node.id)
                if let opened = try? open(entry.node) { result.append((opened, entry.parentTrashed)) } else { unread.append(UnreadTrash(id: entry.node.id, above: [])) }
            }
            after = page.nextCursor
        } while after != nil
        return (result.map { (item: $0.0, parentTrashed: $0.1) }, unread)
    }

    /* This account's own Trash as its screen reads it: each row with the folders above it, and what doesn't open here said to be missing. */
    public func trashList() async throws -> TrashList {
        let read = try await trashRead()
        return TrashList(rows: read.rows.map { trashRow($0.item, parentTrashed: $0.parentTrashed) }, unread: read.unread)
    }

    /* A row of this account's own Trash, with the folders above it as this device knows them. */
    func trashRow(_ item: Opened, parentTrashed: Bool) -> TrashRow {
        var above: [Opened] = []
        var cursor = item.node.parentId
        while let id = cursor, above.count < 256, let folder = self.item(id) {
            above.append(folder)
            cursor = folder.node.parentId
        }
        return TrashRow(item: item, parentTrashed: parentTrashed, above: above)
    }

    /*
     * A family folder's Trash, every page of it asked afresh and opened by its ledger, each row with the folders above it
     * as the server lists them. A row that doesn't open here is said to be missing (`unread`), never left out in
     * silence. The ledger opens nothing of a family let go of meanwhile, so a late page files nothing.
     */
    public func trashList(inFamily workspaceId: String) async throws -> TrashList {
        guard isFamilyWorkspace(workspaceId) else { throw FamilyWriteError.notOpen }
        var list = TrashList()
        var after: String? = nil
        repeat {
            let page = try await api.trashListing(workspaceId: workspaceId, after: after)
            guard areaLedger.isArea(workspaceId: workspaceId) else { throw FamilyWriteError.notOpen }
            for entry in page.items {
                let mine = { (node: NodeView) in node.workspaceId.lowercased() == workspaceId.lowercased() }
                do {
                    // The whole path is this folder's, or none of it is opened: another workspace's folder is no parent here,
                    // and deleting it would take nothing of this one's with it.
                    guard mine(entry.node), entry.ancestors.allSatisfy(mine) else { throw FamilyWriteError.notOpen }
                    // Top first, as they are listed: each opens under the one before.
                    let above = try entry.ancestors.map { try open($0) }
                    let item = try open(entry.node)
                    // A newer row held here says it came back or went elsewhere: not in the Trash any more.
                    if item.node.trashedAt == nil { continue }
                    list.rows.append(TrashRow(item: item, parentTrashed: entry.parentTrashed, above: above.reversed(), mayDelete: entry.mayDelete != false))
                } catch {
                    list.unread.append(UnreadTrash(id: entry.node.id, above: Set(entry.ancestors.filter(mine).map(\.id))))
                }
            }
            after = page.nextCursor
        } while after != nil
        return list
    }

    /* What changed lately (`Recents`); from the tail of the change feed until the catalogue can answer. */
    public func recents(limit: Int = 60) async throws -> Recents {
        if let fast = catalogueRecents(limit: limit) { return fast }
        try refuseEndedSession()
        let workspace = try await loadWorkspace()
        let seq = workspace.changeSeq ?? 0
        try refuseEndedSession()
        // The drive refused while folders are listed below, by another request: the read ends with that, never with rows of it.
        let refusals = driveRefusals
        let feed = try await ownChanges(workspace.workspaceId, since: max(0, seq - 400), limit: 400)
        try refuseEndedSession()
        var latest: [String: NodeView] = [:]
        for change in feed.changes where change.kind == "node" {
            // Folders included, as the catalogue and the other clients list them; the top folder is not a recent item.
            guard let node = change.node, node.parentId != nil, node.trashedAt == nil, node.isFolder || node.currentVersion != nil else {
                if let id = change.node?.id { latest[id] = nil }
                continue
            }
            latest[node.id] = node
        }
        rememberParents(latest.values)
        /*
         * What each folder holds, listed in this read: once, however many of its rows changed. A row held from before never
         * stands in for it: the feed says nothing of what is in a folder put in the Trash, and its listing is refused.
         */
        var there: [String: Set<String>] = [:]
        var items: [Opened] = []
        for node in latest.values {
            // Out while an earlier row was resolved: nothing more is asked.
            try refuseEndedSession()
            try refuseRefused(since: refusals)
            // Its folder by the change itself, or by a row held here that is newer; never by the index, which a listing that was
            // late may have set back meanwhile.
            let held = opened[node.ref]?.node
            guard let folder = (held.map { node.isOlder(than: $0) } == true ? held?.parentId : nil) ?? node.parentId else { continue }
            if there[folder] == nil {
                do {
                    there[folder] = Set(try await openListing(of: folder, in: workspace.workspaceId).listing.children.map(\.id))
                } catch {
                    // A folder that isn't listed leaves its rows out; the session's end, or the read given up, ends the read,
                    // never a shorter Recent answered as whole. Asked again for its next row only when no answer came.
                    try refuseEndedSession()
                    if ErrorWords.isCancellation(error) { throw error }
                    if case DriveAPIError.transport = error { continue }
                    there[folder] = []
                }
            }
            // A row held from before that the listing couldn't replace is not what changed.
            guard there[folder]?.contains(node.id) == true, let row = opened[node.ref], row.node.trashedAt == nil, !row.node.isOlder(than: node),
                  row.node.isFolder || row.node.currentVersion != nil,
                  row.node.changeSeq != node.changeSeq || row.node.currentVersion?.id == node.currentVersion?.id else { continue }
            items.append(row)
        }
        try refuseRefused(since: refusals)
        return Recents(items, limit: limit) { self.opened[$0]?.node.parentId ?? self.parents[$0] }
    }

    /* The versions this account is told of, for a screen to show (`versionsNow` for what is decided by one not being there). */
    public func versions(of ref: NodeRef) async throws -> [VersionListView] { try await history(of: ref).versions }
}

/* What changed lately, two ways: as Home's Recent shows it, and as it is, for search. */
public struct Recents: Sendable {
    /* Home's rows: a recent folder standing in for what it holds (`Opened.collapsedRecents`). */
    public let rows: [Opened]
    /* The newest changes of every type with nothing folded in: what search falls back on before the catalogue. */
    public let latest: [Opened]

    init(_ items: [Opened], limit: Int, parentOf: (String) -> String?) {
        var order = NewestFirst(items, few: limit)
        latest = (0 ..< min(limit, items.count)).compactMap { order.at($0).map { items[$0.at] } }
        rows = Opened.collapsedRecents(&order, limit: limit, parentOf: parentOf)
    }
}

extension Opened {
    public static func byName(_ a: Opened, _ b: Opened) -> Bool {
        if a.isFolder != b.isFolder { return a.isFolder }
        return a.name.localizedStandardCompare(b.name) == .orderedAscending
    }

    /*
     * Recent: newest first; things changed in the same moment by name, then id, as the web orders
     * them, so the list never reshuffles between loads.
     */
    public static func byRecent(_ a: Opened, _ b: Opened) -> Bool {
        newer(a, at: a.changed ?? .distantPast, than: b, at: b.changed ?? .distantPast)
    }

    static func newer(_ a: Opened, at x: Date, than b: Opened, at y: Date) -> Bool {
        if x != y { return x > y }
        let names = a.name.localizedCompare(b.name)
        if names != .orderedSame { return names == .orderedAscending }
        return a.id < b.id
    }

    /*
     * Recent shows a folder once, not again for what it holds (the web's `collapseRecent`), as a window
     * over what changed lately: items are taken newest first by their own time, and one with a kept
     * folder above it (at any depth) is folded into that folder instead of kept. A folder kept later
     * takes in what was kept below it, so the topmost recent folder stands in for everything under
     * it. The walk stops once `limit` rows are kept, so a folder older than that window hides
     * nothing: a file changed today inside it shows on its own. `parentOf` walks up through folders
     * not among `items`; one it doesn't know ends the walk. Each row carries the newest change it
     * stands for as `recentAt`, which Recent sorts by and shows.
     */
    public static func collapsedRecents(_ items: [Opened], limit: Int, parentOf: (String) -> String? = { _ in nil }) -> [Opened] {
        var order = NewestFirst(items, few: limit)
        return collapsedRecents(&order, limit: limit, parentOf: parentOf)
    }

    fileprivate static func collapsedRecents(_ order: inout NewestFirst, limit: Int, parentOf: (String) -> String?) -> [Opened] {
        let items = order.items
        // Where each is: of two by one id, the later one.
        var held: [String: Int] = [:]
        held.reserveCapacity(items.count)
        for at in items.indices { held[items[at].id] = at }
        func parent(_ id: String) -> String? { held[id].flatMap { items[$0].node.parentId } ?? parentOf(id) }
        // Kept rows by id, with the newest change each stands for.
        var kept: [String: Date] = [:]
        // The kept folder above an id, if any: on any line of folders at most one is kept.
        func keptAbove(_ id: String) -> String? {
            var walked: Set<String> = []
            var current = parent(id)
            while let at = current, walked.insert(at).inserted {
                if kept[at] != nil { return at }
                current = parent(at)
            }
            return nil
        }
        var n = 0
        while kept.count < limit, let (at, when) = order.at(n) {
            n += 1
            let item = items[at]
            guard held[item.id] == at else { continue }
            if let above = keptAbove(item.id) {
                kept[above] = max(kept[above] ?? .distantPast, when)
                continue
            }
            var newest = when
            if item.isFolder {
                kept[item.id] = when
                for id in Array(kept.keys) where id != item.id && keptAbove(id) == item.id {
                    newest = max(newest, kept.removeValue(forKey: id) ?? .distantPast)
                }
            }
            kept[item.id] = newest
        }
        return kept.compactMap { id, when in held[id].map { (items[$0], when) } }
            .sorted { newer($0.0, at: $0.1, than: $1.0, at: $1.1) }
            .map { item, when in
                var row = item
                // Nothing to say when no change carried a date.
                row.recentAt = when == .distantPast ? nil : when
                return row
            }
    }

    /* Newest in the trash first, as the server lists it; the id breaks ties so the order holds between loads. */
    public static func byTrashed(_ a: Opened, _ b: Opened) -> Bool {
        let (x, y) = (a.node.trashedAt ?? "", b.node.trashedAt ?? "")
        return x != y ? x > y : a.id < b.id
    }
}

/*
 * A write refused before anything was prepared or sent: the own drive's rows came from this device's copy, or its workspace
 * from the copy kept here, and the server couldn't be reached to bring them up to date. Never a write that may have landed.
 */
public struct CatchingUp: WordedError {
    public var errorDescription: String? { "HushOS is catching up with your files. Try again in a moment." }
}
