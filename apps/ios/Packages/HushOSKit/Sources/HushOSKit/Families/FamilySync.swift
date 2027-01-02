import Foundation
import HushOSCore
import os

private let familyLog = Logger(subsystem: "com.hushos.app", category: "family")

/*
 * Syncing one family on this phone (docs/groups-mobile-plan.md, iOS 1; the web's
 * apps/web/src/lib/groups/sync.ts and pins.ts): the member list from route 5, accepted by the
 * core's area ledger against this person's marks (the device record, the settings pin, and the
 * chain committed this session); the record written from that acceptance only, never over a
 * record at a later roster version; every family folder from route 25 opened from its grant
 * and its top folder listed through the ledger; and only then the settings pin brought up to
 * the acceptance with the folders just opened. Nothing here writes a family folder; the vault's
 * writes there take their keys from the same ledger and their records' forms from `prior`.
 *
 * Every rule (what is a rollback, a fork, a race, whose grant opens what) is the core's; this
 * file fetches, stores and keeps the order. Runs for one family at a time: a second sync of the
 * same family waits for the first.
 */

/* Whether a family folder could be written on this device, as the web words it (sync.ts areaWrite). */
public enum AreaWrite: Sendable, Equatable {
    case writable, readOnly, keysChanged
}

/* One family folder, as this device opened it. */
public struct FamilyArea: Sendable, Equatable, Identifiable {
    public let workspaceId: String
    /* From the top folder's sealed metadata; nil when it did not open. */
    public var name: String?
    public var root: NodeView?
    /* The folder's key opened from a grant the member list vouches for. */
    public var opened = false
    /* Its top folder opened through the ledger at the member list's latest key version. */
    public var rootListed = false
    public var rotating = false
    public var write: AreaWrite = .readOnly
    /* The key change route 25 names running here; one that doesn't read is `rotating` and never walked. */
    public var rotation: SpaceList.Rotation? = nil
    /* The folder's place in its change feed at this check: the server moves it for every item given new keys. Nil where it gave none. */
    public var changeSeq: Int? = nil
    public var id: String { workspaceId }

    /*
     * Whether this device has its own reason to walk the folder's key change (the web's
     * ownReasonToWalk): a member-list key change this device saw re-key the top folder, opened at
     * the member list's latest key version. A subtree's run, or one the server names on its own
     * word, is never walked.
     */
    public var ownReasonToWalk: Bool {
        guard let rotation, let root, opened, rootListed else { return false }
        return rotation.nodeId.lowercased() == root.id.lowercased() && rotation.targetEpoch == root.keyEpoch
    }

    /* The walk this device has its own reason to run here, or nil. */
    /*
     * A key change of one item in the folder (its share or link ended), running: not its top folder's. Resumed by a
     * manager's device or the member who started it (FamilySync.rekeyDueItems), from the server's node and target.
     */
    public var itemWalkTarget: WalkTarget? {
        guard let rotation, let root, opened, rotation.nodeId.lowercased() != root.id.lowercased() else { return nil }
        return WalkTarget(workspaceId: workspaceId, rotationId: rotation.id, nodeId: rotation.nodeId, targetEpoch: rotation.targetEpoch, changeSeq: changeSeq)
    }

    public var walkTarget: WalkTarget? {
        guard ownReasonToWalk, let rotation else { return nil }
        return WalkTarget(workspaceId: workspaceId, rotationId: rotation.id, nodeId: rotation.nodeId, targetEpoch: rotation.targetEpoch, changeSeq: changeSeq)
    }

    /* What its row says under its name, in the web's words (s/$groupId/index.tsx, areaLine): only something out of the ordinary. */
    public var line: String? {
        // Its top folder didn't open through the ledger (a key the member list never committed to, NOT_COMMITTED_ROOT): Couldn't check.
        if !opened || root == nil || name == nil { return "Couldn’t check this folder’s keys" }
        switch write {
        case .readOnly: return "Open only: its keys couldn’t be checked here"
        case .keysChanged: return "Its keys changed. Open it to check again."
        case .writable: return rotating ? "Finishing a key change…" : nil
        }
    }

    /* Whether it can be opened here: its key and its top folder both opened. */
    public var openable: Bool { opened && root != nil && name != nil }
}

/* A member as the accepted member list names them: roles are the list's, names come from route 3. */
public struct FamilyMember: Sendable, Equatable, Identifiable {
    public let userId: String
    public let roles: [String]
    /* The key commitment of their entry's four keys (the web's entryCommitment); nil when it makes none. */
    public var commitment: String? = nil
    /* The member list version this entry last changed at (let in, a role, their keys): what a removal is held to. */
    public var since: UInt64 = 0
    public var id: String { userId }
}

/*
 * Folders this family's member list names that aren't its own (the ledger's `foreign_listings`),
 * one notice per owner: another family (`owner`), or this account's own files (nil). Ignored for
 * every decision; said on the family's page with the web's words (copy.ts, foreign-listing).
 */
public struct ForeignNotice: Sendable, Equatable {
    public let owner: String?
    public let count: Int

    public func title(family: String) -> String {
        if owner == nil { return "\(family)’s member list names your own files" }
        return count == 1 ? "\(family)’s member list names a folder that isn’t its own" : "\(family)’s member list names folders that aren’t its own"
    }

    public func body(family: String, familyOf: (String) -> String?) -> String {
        let them = count == 1 && owner != nil ? "it" : "them"
        let what = owner.map { "\(count == 1 ? "one" : String(count)) of \(familyOf($0) ?? "another family")’s folders" } ?? "your own files, in My files"
        return [
            "It names \(what).",
            "HushOS ignored that, so nothing in \(them) changed.",
            "Someone who manages, or managed, \(family) signed it. Tell its other members.",
        ].joined(separator: " ")
    }
}

public struct FamilyView: Sendable, Equatable {
    public let groupId: String
    public let rosterVersion: UInt64
    public let rosterDigest: String
    public let groupKeyVersion: UInt64
    public let members: [FamilyMember]
    public internal(set) var areas: [FamilyArea]
    /* This device's saved check didn't open (a master-key rotation) and the family was checked from the start. */
    public let recordReset: Bool
    /* A roster named keys that aren't this account's for its entry: the web's hard warning. */
    public let ownEntryWrong: Bool
    /* The member list still names this account's previous keys: a note, not a warning. */
    public let ownEntryBehind: Bool
    public let foreign: [ForeignNotice]
    /* The family's sharing setting as its member list signs it (docs/family-sharing-design.md 1): Off unless a manager set it. */
    public var sharing: SharingPolicy = .off
    /* The member list carries a setting this build doesn't know: shown, never changed here ("Update HushOS…"). */
    public var unknownPolicies = false
    /* Whether the setting lets this account share from the family's folders (`AcceptedRosters.mayShare`). */
    public var mayShare = false
    /* Who may take the family over once nobody manages it, as the member list signs it. */
    public var standIn: String?

    /*
     * What the managers' list of shares and links was read against; another value means it is read again. A share or link goes
     * as its item gets new keys, which moves the folder's `changeSeq`, or with the member list. The end of a key change takes
     * none away and moves nothing.
     */
    public var sharesAsOf: [String] { [groupId, rosterDigest] + areas.map { "\($0.workspaceId):\($0.changeSeq ?? 0)" }.sorted() }
}

/* The hard warning's technical details: what was shown differently, at which version, and where each side came from. */
public struct FamilyFork: Sendable, Equatable {
    public struct Side: Sendable, Equatable {
        public let digest: String
        /* "your account’s earlier check", "this device’s earlier check", "what the server shows now". */
        public let from: [String]
    }
    public let memberList: Bool
    public let version: UInt64
    public let sides: [Side]
}

public enum FamilyState: Sendable, Equatable {
    /* Accepted the invitation, not let in yet. */
    case waiting
    /* Nothing on this device or in the account's settings checked the family: only joining can start it. */
    case unchecked
    case accepted(FamilyView)
    /* The member list was shown differently to this person: nothing opens. */
    case fork(FamilyFork)
    /* The server said this account is not in the family: what the phone kept of it is gone. */
    case wiped
    /* Couldn't check: the words to show (FamilyWords), and why, which decides what stays open. */
    case failed(String, FamilySync.FailureCause = .refusal)

    /* No answer about the family: nothing was decided, and what is open of it stays, read only. */
    public var unanswered: Bool { if case .failed(_, .noAnswer) = self { true } else { false } }
}

/*
 * A family folder item, as the web's Info and mark say it: the mark (nil when nothing is
 * marked), Info's "Changed by" for the worst record, "Written by" and "Keys replaced by" for a
 * re-keyed item, and "Verified by <family>" when every record verified on the family's word.
 */
public struct FamilyVerdict: Sendable, Equatable {
    public let mark: FamilyMark?
    public let changedBy: (label: String, words: String)?
    public let writtenBy: String?
    public let replacedBy: [String]
    public let verifiedBy: String?
    /* Who wrote it, when nobody checked them (a family taken on first use) and no mark speaks instead: Info's "Added by". */
    public var seen: FamilySeen? = nil
    /* Who wrote what it holds now, where that checked: Info's "Added by" of a file a tool made from one sent through a link. */
    public var maker: String? = nil

    public var provenance: Provenance? { mark.map { .family($0) } }

    public static func == (a: FamilyVerdict, b: FamilyVerdict) -> Bool {
        a.mark == b.mark && a.changedBy?.label == b.changedBy?.label && a.changedBy?.words == b.changedBy?.words
            && a.writtenBy == b.writtenBy && a.replacedBy == b.replacedBy && a.verifiedBy == b.verifiedBy && a.seen == b.seen
            && a.maker == b.maker
    }

    /* Everything unchecked: whom to judge by didn't load. */
    static let unchecked = FamilyVerdict(
        mark: FamilyMark(label: "Couldn’t check", lines: [FamilyLines.couldntCheck], danger: false, retry: true, check: nil),
        changedBy: ("Changed by", "Not checked"), writtenBy: nil, replacedBy: [], verifiedBy: nil
    )
}

extension FamilyState {
    /*
     * The family folder of `workspace` as this device may write it now: only from the family's accepted check, its
     * area openable and writable. A view kept for reading while a check gets no answer (`failed`) never counts.
     */
    public func writableArea(_ workspace: String) -> FamilyArea? {
        guard case .accepted(let view) = self else { return nil }
        return view.areas.first { $0.workspaceId.lowercased() == workspace.lowercased() && $0.openable && $0.write == .writable }
    }
}

/*
 * Who wrote a family item whose writer nobody checked (2.6, first use): Info's "Added by <name>"
 * with "Not verified · Check it's <first name>", as personal files say it. The account id picks
 * the check: the family's member check for a member, the person's own otherwise.
 */
public struct FamilySeen: Sendable, Equatable {
    public let name: String
    public let userId: String
    public let email: String?
}

struct FamilyFailure: Error, LocalizedError, Equatable {
    let message: String
    var errorDescription: String? { message }
    /* Route 2 no longer lists the family, or route 3 answered not-member: what was opened is wiped. */
    static let notInFamily = FamilyFailure(message: "You’re not in this family any more.")
}

public actor FamilySync: FamilyJudge {
    let vault: Vault
    let api: GroupsAPI
    let records: FamilyRecords
    let now: @Sendable () -> Date
    /* The last piece of work queued for each family: syncs and the join's steps run one at a time per family (the web's lock). */
    private var tails: [String: Task<Void, Never>] = [:]
    /* Each family's members and their identities from the last sync (routes 3 and 6). */
    private var details: [String: GroupDetail] = [:]
    private var identities: [String: [String: MemberIdentity]] = [:]
    var families: [String: String] = [:]
    /* Each family as route 2 or a caller last named it, for checking it again from a write that waits. */
    var summaries: [String: GroupSummary] = [:]
    /* Syncs not finished yet, per family: uploads waiting together share the one running rather than queue one each. */
    private var running: [String: Int] = [:]
    private var areasOf: [String: [String]] = [:]
    /* Each family folder's own top folder, by its workspace, as the last check found it. */
    private var topOf: [String: String] = [:]
    func topFolder(of workspaceId: String) -> String? { topOf[workspaceId.lowercased()] }
    /* Every family folder this process learned of, to its family: never forgotten in a session (a wipe or fork keeps it a family folder). */
    private var groupsOf: [String: String] = [:]
    /* Families route 2 stopped listing that this session wiped on the server's not-member: not asked about again unless listed again. */
    private var settledUnlisted: Set<String> = []
    /* A 401 a sync met, until the app takes it (takeEnded). */
    var endedBy: (any Error)?
    /*
     * Whether this person vouched for each family (Settings.familyChecked), read after every
     * accepted sync: until it is, a family reads as first use (an under-claim, never an over-claim).
     */
    var vouched: [String: Bool] = [:]
    /* Each family's chain as this process last committed it. */
    private var chains: [String: AcceptedRosters] = [:]
    /* Families whose departures this device is marking left now (finishDepartures), in their turn. */
    var finishing: Set<String> = []
    /* Why the call or the staging that just came to `refused` did (set and read in the family's turn). */
    enum Refusal { case answered(CallAnswer), notYet, continueFirst }
    var refusals: [String: Refusal] = [:]
    /* When a family's due work last landed something here or was refused (dueNow). */
    var dueSettled: [String: Date] = [:]
    /*
     * Members whose new keys no signed link leads to, by family: not tried at every check (newKeysDue). Each with the entry
     * the member list had for them then (its key commitment), since another entry is another question.
     */
    var unlinkedKeys: [String: [String: String?]] = [:]
    /* How many folder keys one call may bring; a test needs fewer. */
    var grantsPerCall = FamilySync.maxGrantsPerCall
    /* The versions of each family's list that name none of this account's keys, judged with those the server has now (accept). */
    private var wrongAsServed: [String: [UInt64]] = [:]
    /*
     * The family folders the chain this process last committed lists as live (every listed folder less its tombstones),
     * lowercase: what marking someone left gives new keys, as the core reads them.
     */
    func liveAreas(_ groupId: String) -> [String] {
        guard let chain = chains[groupId] else { return [] }
        return Set(chain.areaKeys().keys).subtracting(chain.retiredAreas()).map { $0.lowercased() }.sorted()
    }
    /* Families whose last refusal was a fork (lowercase): a later refusal keeps the core's fork. A commit clears it. */
    private var forked: Set<String> = []
    /*
     * One family pass (the app's refreshFamilies: route 2, then every family listed): route 25 answers for every family of
     * the account at once, so the pass asks for it once rather than once per family. The answer belongs to the pass's own
     * task (`inPass`, a task-local the work it starts inherits): no other sync sees it, an act's own sync after it lands
     * included, and it is gone when the pass ends however it ends (a cancel too).
     */
    final class PassSpaces: @unchecked Sendable {
        private let lock = NSLock()
        private var held: (spaces: [SpaceList.Entry], landings: UInt64)?
        private var over = false
        /* The listing, while the pass runs and no call has landed since it was asked for (`landings` then). */
        func spaces(landings: UInt64) -> [SpaceList.Entry]? {
            lock.withLock { over ? nil : held.flatMap { $0.landings == landings ? $0.spaces : nil } }
        }
        func keep(_ spaces: [SpaceList.Entry], landings: UInt64) { lock.withLock { if !over { held = (spaces, landings) } } }
        /* The pass returned: a task it started that outlives it (a walk) asks for itself. */
        func end() { lock.withLock { over = true; held = nil } }
    }
    @TaskLocal static var pass: PassSpaces?

    /* `work` runs on the caller's actor (the app's refreshFamilies is the main actor's). */
    public static func inPass<T>(isolation: isolated (any Actor)? = #isolation, _ work: () async throws -> T) async rethrows -> T {
        let pass = PassSpaces()
        defer { pass.end() }
        return try await $pass.withValue(pass, operation: work, isolation: isolation)
    }

    /*
     * `work` with no pass, on the caller's actor: for a task created under a pass whose work is its own (a walk, a
     * release adopted), which would otherwise inherit the pass's listing.
     */
    public static func outsidePass<T>(isolation: isolated (any Actor)? = #isolation, _ work: () async throws -> T) async rethrows -> T {
        try await $pass.withValue(nil, operation: work, isolation: isolation)
    }

    /*
     * A task of its own on the main actor (a walk, a release adopted) that may be started under a pass: it runs outside
     * it, so it never reads the pass's listing, while the pass runs or after.
     */
    @discardableResult
    public static func taskOutsidePass(_ work: @escaping @MainActor @Sendable () async -> Void) -> Task<Void, Never> {
        Task { @MainActor in await outsidePass { await work() } }
    }

    /* Route 25, as the pass this sync runs in has it (asked at most once in it, and again after a call lands), else asked now. */
    private func passSpaces() async throws -> [SpaceList.Entry] {
        guard let current = Self.pass else { return try await api.spaces() }
        let at = landings
        if let spaces = current.spaces(landings: at) { return spaces }
        let spaces = try await api.spaces()
        current.keep(spaces, landings: at)
        return spaces
    }
    /* Every folder of a family's, as the server lists them now: one may not be open on this phone. */
    public func folderWorkspaces(of groupId: String) async throws -> Set<String> {
        Set(try await api.spaces().filter { $0.space.kind == "group" && $0.space.groupId?.lowercased() == groupId.lowercased() }
            .flatMap(\.areas).map { $0.workspaceId.lowercased() })
    }

    /* The folders that stay when this account goes: of every family somebody else is in too. None on a server without families. */
    public func sharedFolderWorkspaces() async throws -> Set<String> {
        let spaces: [SpaceList.Entry]
        do { spaces = try await api.spaces() } catch let error as GroupsAPIError where error.status == 501 { return [] }
        var out: Set<String> = []
        for (groupId, entries) in Dictionary(grouping: spaces.filter { $0.space.kind == "group" }, by: { $0.space.groupId?.lowercased() }) {
            guard let groupId, try await api.group(groupId).members.filter({ $0.state == "active" }).count > 1 else { continue }
            out.formUnion(entries.flatMap(\.areas).map { $0.workspaceId.lowercased() })
        }
        return out
    }

    /* Chain calls this sync saw land: each makes a pass's folder listing from before it stale. */
    var landings: UInt64 = 0
    /* By run: the folder's change number when only a newer version of the app could finish it (`leftForUpdate`). */
    var outdatedWalks: [String: Int] = [:]
    /* Families accepted in this process and not refused, forked or wiped since (lowercase): whose proven folders' copies may stay. */
    private var acceptedFamilies: Set<String> = []
    /* Families whose latest check ended accepted: not one that got no answer since, which leaves what is open open. */
    public nonisolated var standing: FamilyStanding { vault.familyStanding }
    /* Folders route 25 left out of each family's listing in the check now running: what was kept from them goes only if it ends accepted. */
    private var unlisted: [String: Set<String>] = [:]
    /* The families the app's queue holds something of (`StillHere`). */
    let queued: @Sendable () async -> Set<String>
    /* Families a leave from this phone is being sent for. */
    var leavingNow: Set<String> = []

    public init(vault: Vault, api: GroupsAPI? = nil, records: FamilyRecords = .shared, now: @escaping @Sendable () -> Date = { Date() },
                temporary: URL = Unbacked.familyCopies, drafts: DraftStore = .shared, filesDomains: FamilyFilesDomains? = nil,
                queued: @escaping @Sendable () async -> Set<String> = { await StillHere.queued() }) {
        self.vault = vault
        self.queued = queued
        self.drafts = drafts
        // Whoever finds a family let go of (this process's sync, its reconcile, a leave), its Files location goes with it.
        let owner = AccountOwner(vault.session)
        let domains = filesDomains ?? Self.defaultFilesDomains
        self.filesDomains = domains
        if let domains {
            // Bound to the session this sync belongs to: a late refusal of an ended session lets nothing of the next one go.
            // Asked under the store's lock against the shared keychain too: another process's sign-in (the same account
            // again, a new token) ends this session for every process before this one learns of it.
            let born = vault.copySession
            let signedIn = vault.session
            let lettingGo: @Sendable (String, UInt64) -> Void = { groupId, _ in domains.letGo(groupId, owner: owner, session: born, signedIn: signedIn) }
            releases = FamilyReleases(lettingGo: lettingGo)
        } else {
            releases = FamilyReleases()
        }
        self.api = api ?? GroupsAPI(drive: vault.api)
        // Kept to its vault's session, never the one open as it is made: a sync made late for a replaced vault
        // deletes and writes no record or copy, its first sweep included, since those there now are the next session's.
        let session = vault.copySession
        self.session = session
        self.records = records.bound(to: session)
        // The families start with nothing proven: every family copy goes before any family download (sweepCopies).
        TemporaryCopies.sweepFamily(keeping: [], in: temporary, session: session)
        // What an earlier run was deleting when it was stopped goes, whatever the network: off every list already, its files
        // on a task of their own (a sync may be made on the main thread).
        let signedIn = vault.session
        removalsFinished = Task.detached { [home = Offline.home] in Offline.$home.withValue(home) { _ = Offline.finishRemovals(for: signedIn) } }
        self.now = now
        self.temporary = temporary
    }

    /* Removals an earlier run left, finished. */
    nonisolated let removalsFinished: Task<Void, Never>

    /* Where the editors' unsaved changes are kept, which a family's end takes. */
    private let drafts: DraftStore
    /* This process's temporary folder, where opened copies of family items are kept (TemporaryCopies.openedFolder). */
    let temporary: URL
    /* The session this sync belongs to (CopySession): its cleanup and record writes do nothing once it ended. */
    public nonisolated let session: CopySession

    /*
     * Every family this sync let go of (a wipe, a refusal, a fork, a wipe that couldn't finish),
     * whoever found it: a sync, route 2's reconcile, a leave or member check, a join, the background
     * pass. The screens take them from here, so none is shown only to whoever asked.
     */
    public nonisolated let releases: FamilyReleases
    /* The families' Files locations this sync's let-gos take, and whose revocation generations its checks carry. */
    nonisolated let filesDomains: FamilyFilesDomains?
    /* Whether this session's families need the background check (FamilyWalkWork), as a join or route 2 finds. */
    public nonisolated let familyWork = FamilyWorkHook()
    /* Told of each new list of families and each check that ended, whoever asked: what "I'm here" goes by (Here.swift). */
    public nonisolated let looks = FamilyLooks()
    /* The newest list of families, and how the last check of each ended (OwnKeys). */
    var lists = NewestList()
    var lastStates: [String: FamilyState] = [:]

    /*
     * The screens' listener for `releases`, handed this sync on each post. It never holds the sync
     * itself (the sync holds the listener), so a replaced session's sync, its vault and the keys they
     * cache go with it; `detach` lets go of it at once.
     */
    public nonisolated func onReleases(_ handler: @escaping @Sendable (FamilySync) -> Void) {
        releases.listen { [weak self] in
            guard let self else { return }
            handler(self)
        }
    }

    /* The session ended or was replaced: nothing of it reaches the screens or the scheduler again. */
    public nonisolated func detach() {
        releases.listen(nil)
        standing.listen(nil)
        familyWork.set(nil)
        looks.listen(nil)
    }

    /*
     * The background check wanted, or not, for this sync's session only: once that session ended
     * (another account signed in, a sign-out), a late answer never schedules or cancels the next
     * session's check.
     */
    nonisolated func wantWork(_ wanted: Bool) {
        guard session.stands else { return }
        familyWork.call(wanted)
    }

    /*
     * One per session in this process: the app's screens and any background task share it. None
     * for a vault whose session ended or that a later vault replaced (a family request of the last
     * session that runs after a sign-in): it would take the new session's place.
     */
    private static let registry = Registry()
    public static func shared(for vault: Vault) -> FamilySync? { registry.sync(for: vault) }

    /*
     * Sign-out (and deletion, and a removed device): the session's sync goes, the ledger it held is
     * wiped, and the session's vault is let go, so nothing keeps the family keys alive.
     */
    public static func forget() {
        registry.forget()
        Vault.forgetCurrent()
    }

    static func forget(_ vault: Vault) { registry.forget(vault) }

    private final class Registry: @unchecked Sendable {
        private let lock = NSLock()
        private weak var vault: Vault?
        private var current: FamilySync?
        /* The latest vault a sync was made for (Vault.serial): an earlier one is replaced, whether its sync is held or not. */
        private var latest: UInt64 = 0
        func sync(for vault: Vault) -> FamilySync? {
            lock.withLock {
                if let current, self.vault === vault, vault.copySession.stands, !vault.isOver { return current }
                guard vault.serial >= latest, vault.copySession.stands, !vault.isOver else { return nil }
                latest = vault.serial
                let made = FamilySync(vault: vault)
                self.vault = vault
                current = made
                return made
            }
        }
        /* With `ended`, that vault's alone, once its session is over: the next one's sync may be here by now. */
        func forget(_ ended: Vault? = nil) {
            let dropped = lock.withLock { () -> FamilySync? in
                if let ended, vault !== ended { return nil }
                defer { current = nil; vault = nil }
                return current
            }
            dropped?.vault.areaLedger.clear()
        }
    }

    var ledger: AreaLedger { vault.areaLedger }
    nonisolated var userId: String { vault.session.userId }

    /* Route 2: the families whose ids are ids (a server's other strings never reach a path or a file name). */
    public func list() async throws -> [GroupSummary] {
        let ask = lists.asks(at: .now)
        var said: Result<[GroupSummary], any Error>
        var over = false
        do { said = .success(try await api.listGroups().filter { FamilyRecords.valid($0.id) }) } catch {
            // Called off by whoever asked, a stopped pass of photo backup too: that says nothing of any family.
            if Task.isCancelled || BackupTurn.current.map({ (try? $0.mayWork()) == nil }) == true { throw error }
            said = .failure(error)
            // The session's end is no matter of which list is newer.
            let cause = Self.cause(of: error)
            over = cause == .session
            if !over, cause != .noAnswer, lists.refused(error, to: ask) { standing.listRefused(error) }
        }
        if !over, let later = lists.since(ask) { said = later } else if case .success(let groups) = said {
            for group in groups {
                families[group.id] = group.name
                summaries[group.id] = group
            }
            if lists.came(groups, to: ask) { looks.told() }
        }
        if lists.refusal == nil { standing.listCame() }
        do { return try said.get() } catch {
            // No list, whoever's refusal that is: no check of any family in it. Nothing kept is changed until one ends accepted again.
            standing.unsure(nil)
            await vault.familyChecked(nil, accepted: false)
            throw error
        }
    }

    /*
     * A family's folders open in this process's ledger for a write that may run without the
     * screens (the upload queue, after a background launch): checked now unless this process
     * already accepted it. Throws the family's words when it isn't accepted.
     */
    public func ensureOpen(_ groupId: String) async throws {
        // Its last check ended accepted and nothing was refused since (a refusal drops the chain), the families' list neither: open already.
        if !standing.waits(groupId), chains[groupId] != nil, areasOf[groupId] != nil, ledger.isArea(workspaceId: areasOf[groupId]?.first ?? "") { return }
        let summary: GroupSummary
        if standing.listRefusal == nil, let known = summaries[groupId] { summary = known } else {
            // Asked once where the list leaves it out. Tried again, it goes by its own check below: accepted there, it is in it.
            summary = try await listedNow(groupId, waits: true)
        }
        switch await sync(summary) {
        case .accepted: return
        case .failed(let words, .noAnswer): throw DriveAPIError.transport(words)
        // Refused for the app's version, not for the family: the queue waits for the update.
        case .failed(let words, .outdated): throw DriveAPIError.server(426, words)
        case .failed(let words, _): throw FamilyFailure(message: words)
        case .wiped: throw FamilyFailure.notInFamily
        default: throw FamilyFailure(message: FamilyWords.openAgain)
        }
    }

    /*
     * The family as the list has it now, for something of somebody's that is to go into it. A list can leave a family out by
     * mistake: only the server's own not-member ends it (`notInFamily`, and what this phone holds of it goes, as at any other
     * end). Without an answer, or still served, it is the network's, to be asked again. `waits`: so is a refused list, which says
     * nothing of this family, for the queue, which waits for one that comes. A server without families has none.
     */
    func listedNow(_ groupId: String, waits: Bool = false) async throws -> GroupSummary {
        do {
            let listed: [GroupSummary]
            do { listed = try await list() } catch where waits && ((error as? GroupsAPIError)?.status == 403 || error is DecodingError) { throw DriveAPI.noAnswer(error) }
            if let found = listed.first(where: { $0.id.lowercased() == groupId.lowercased() }) { return found }
            // Asked and acted on in one turn: an answer from before a check or a join accepted the family never ends it after.
            let ended = try await exclusive(groupId) { () async throws -> Bool in
                guard try await self.notMember(groupId) else { return false }
                if await self.unlisted(listed).contains(groupId.lowercased()) {
                    // One that couldn't finish is asked about again.
                    if case .wiped = await self.removedInTurn(groupId).state, await self.nothingLeft(groupId) { await self.forgetSession(groupId) }
                }
                return true
            }
            throw ended ? FamilyFailure.notInFamily : DriveAPIError.transport(FamilyWords.noAnswer) as any Error
        } catch where Self.transient(error) {
            throw DriveAPI.noAnswer(error)
        }
    }

    /* Route 5 asked about a family the list leaves out: true only on the server's not-member; any answer but that and the family itself is thrown. */
    func notMember(_ groupId: String) async throws -> Bool {
        do { _ = try await api.rosters(groupId, after: 0) } catch let error as GroupsAPIError where error.isNotMember { return true }
        return false
    }

    /*
     * Families this phone holds (a device record, or a chain accepted this session) that route 2 no
     * longer lists: each asked about once (route 5 from the record's version). Only the server's
     * 404 `not-member` wipes one, as any sync's does (`wipe`); a family still served (route 2 caught
     * between two states) or no answer at all changes nothing. A list that didn't load never reaches
     * here: nothing is unlisted without one. The wiped families, by id; and those the server said
     * not-member of whose wipe couldn't store the guard it hands back (`failed`, with the words to
     * show, as a sync's failed wipe says them): kept, with their device record, and asked again.
     */
    public func listReconciling() async throws -> (listed: [GroupSummary], removed: [String], failed: [String: String]) {
        // Route 2 first: when it doesn't load, nothing is unlisted and nothing is asked about.
        let listed = try await list()
        let (removed, failed) = await reconcile(listed: listed)
        return (listed, removed, failed)
    }

    func reconcile(listed: [GroupSummary]) async -> (removed: [String], failed: [String: String]) {
        settledUnlisted.subtract(listed.map { $0.id.lowercased() })
        var wiped: [String] = []
        var failed: [String: String] = [:]
        for groupId in await unlisted(listed).sorted() {
            switch await checkUnlisted(groupId) {
            case .kept: break
            case .wiped:
                wiped.append(groupId)
                releases.post(groupId, Revised(state: .wiped, revision: Self.revise()))
            case .failed(let words):
                failed[groupId] = words
                releases.post(groupId, Revised(state: .failed(words, .removal), revision: Self.revise()))
            }
        }
        // Still in a family, or one whose removal isn't settled yet: the background check keeps going. Only the background
        // pass, still in its session, lets it go (backgroundPass).
        if listed.contains(where: { $0.state == "active" }) || !failed.isEmpty { wantWork(true) } else if await !unsettled(listed).isEmpty { wantWork(true) }
        return (wiped, failed)
    }

    /*
     * The families this phone knows that `listed` doesn't name, but for those the server said this account isn't in. Any left
     * once they were asked about (`listReconciling`) may still hold what is looked for.
     */
    public func unlisted(_ listed: [GroupSummary]) async -> Set<String> {
        // Every family something may still be here of, its record gone or not: nothing of it outlives the family.
        let held = await stillHere().union(groupsOf.values.map { $0.lowercased() })
        return held.filter(FamilyRecords.valid).subtracting(settledUnlisted).subtracting(listed.map { $0.id.lowercased() })
    }

    private enum Unlisted: Sendable { case kept, wiped, failed(String) }

    /* One family route 2 stopped listing, asked about in its own turn. */
    private func checkUnlisted(_ groupId: String) async -> Unlisted {
        await exclusive(groupId) { await self.askUnlisted(groupId) }
    }

    private func askUnlisted(_ groupId: String) async -> Unlisted {
        do {
            // It ended before, and may be left with a note alone: its end is finished whatever the server says now.
            try await finishEnd(groupId)
            _ = try await api.rosters(groupId, after: Int(records.read(userId: userId, groupId: groupId)?.rosterVersion ?? 0))
            // Still served: a list caught mid-change, never a removal. The next list that names it has it checked.
            if standing.waits(groupId) { standing.unsure(groupId) }
            return .kept
        } catch let error as GroupsAPIError where error.isNotMember {
            do {
                try await wipe(groupId)
            } catch {
                // The guard the wipe hands back couldn't be stored (or read): nothing of the family was let go of, and
                // nothing of it opens here; said as a sync's failed wipe is, and asked again on the next pass.
                await refuse(groupId)
                return .failed(FamilyWords.error(error))
            }
            forgetSession(groupId)
            return .wiped
        } catch {
            // No answer, a 5xx, any other refusal: nothing is taken away, and nothing kept from it is changed until a check is accepted.
            standing.unsure(groupId)
            await vault.familyChecked(groupId, accepted: false)
            return .kept
        }
    }

    /*
     * A wiped family's place in route 2 goes with it, and it isn't asked about again this session
     * unless route 2 lists it again. Its folders stay family folders (`groupsOf`): never opened under
     * a personal key, whatever a server says later.
     */
    func forgetSession(_ groupId: String) {
        summaries[groupId] = nil
        families[groupId] = nil
        settledUnlisted.insert(groupId.lowercased())
    }

    /* Whether its record and the note of its end are gone. */
    private func nothingLeft(_ groupId: String) -> Bool {
        records.read(userId: userId, groupId: groupId) == nil && !records.ending(userId: userId, groupId: groupId)
    }

    /* Route 3 as the last sync read it: who is in the family, named by the server. */
    public func detail(_ groupId: String) -> GroupDetail? { details[groupId] }

    /* Routes 14 and 15: the mailed invitation opened, then accepted (which lets nobody in; the join screen comes next). */
    public func openInvitation(_ token: String) async throws -> Invitation { try await api.openInvitation(token) }
    public func acceptInvitation(_ token: String) async throws -> String { try await api.acceptInvitation(token) }

    /* Route 3 read now (it answers someone who accepted, too): who manages the family, for the join screen to name. */
    public func members(_ groupId: String) async throws -> GroupDetail {
        let detail = try await api.group(groupId)
        details[groupId] = detail
        return detail
    }

    /* Every family folder this process knows of, to its family id. */
    public func familyAreas() -> [String: String] { groupsOf }

    /* Folders route 25 named for the family and derived under it: family folders for the rest of the session. */
    private func note(_ areas: [String], of groupId: String) async {
        for area in areas { groupsOf[area.lowercased()] = groupId }
        await vault.noteFamilyWorkspaces(areas, of: groupId)
    }

    /* One family synced, after any sync of it already running. */
    public func sync(_ summary: GroupSummary) async -> FamilyState { await syncRevised(summary).state }

    /* A sync's outcome and the revision it ran at (`FamilySync.revise`), for the screens to order answers by. */
    public struct Revised: Sendable {
        public let state: FamilyState
        public let revision: UInt64
        /* The family's Files revocation generation as the check began (FamilyFilesDomains); nil when none was taken. */
        public var filesGeneration: UInt64? = nil
        /* Why a `.failed` sync failed; nil for any other state. */
        public var cause: FailureCause? { if case .failed(_, let cause) = state { cause } else { nil } }
        /* Nobody said anything of the family (`Offline.unanswered`): less than `.noAnswer`, which is also a check that was cancelled. */
        var unanswered = false

        public init(state: FamilyState, revision: UInt64, filesGeneration: UInt64? = nil) {
            self.state = state
            self.revision = revision
            self.filesGeneration = filesGeneration
        }

        /*
         * Whether it lets the family's Files location go: a definite removal, refusal, fork, or a family not in; never no answer,
         * a lost session or an app too old, which say nothing of the family.
         */
        public var letsFilesGo: Bool {
            switch cause {
            case .noAnswer, .session, .outdated: false
            case .refusal, .removal, nil: FamilyReleases.letsGo(state)
            }
        }
    }

    /* `run` in the family's turn, with its revision. */
    func revisedRun(_ summary: GroupSummary, observed: UInt64? = nil) async -> Revised {
        failedUnanswered.remove(summary.id)
        let state = await run(summary)
        var revised = Revised(state: state, revision: Self.revise(), filesGeneration: observed)
        revised.unanswered = state.unanswered && failedUnanswered.contains(summary.id)
        lastStates[summary.id] = state
        looks.told()
        return revised
    }

    /*
     * Why a sync failed, decided from the failure itself (`cause(of:)`), never from the words shown for it. Only `noAnswer`
     * leaves the family's folders and files on screen.
     */
    public enum FailureCause: Sendable, Equatable {
        /* No answer (`transient`): nothing is decided about the family. */
        case noAnswer
        /* The session ended (401): the person signs in again. */
        case session
        /* This version of the app is no longer served (426): nothing opens until it is updated, and nothing goes for it. */
        case outdated
        /* A definite refusal (the chain didn't check, a rollback, keys that didn't verify), and any answer this app can't place. */
        case refusal
        /* The server said this account isn't in the family, but this phone couldn't let go of it yet (its guard not stored). */
        case removal
    }

    /* The families whose last sync failed because nobody said anything, for its `Revised` (set and read in the family's turn). */
    private var failedUnanswered = Set<String>()

    public static func cause(of error: Error) -> FailureCause {
        if FamilyFilesSource.endsSession(error) { return .session }
        if transient(error) { return .noAnswer }
        if AppUpdate.needed(error) { return .outdated }
        return .refusal
    }

    /*
     * Revisions for every family, taken inside the family's turn as an answer is settled: a later
     * revision is a later look at the family, whenever it was asked for. Process-wide, so what
     * publishes without one (a join, a removal the list found) can take the latest.
     */
    private static let revisions = OSAllocatedUnfairLock(initialState: UInt64(0))
    static func revise() -> UInt64 { revisions.withLock { $0 += 1; return $0 } }

    /* A look at the families now, later than every one taken before (a join's acceptance shown without one). */
    public static func newestLook() -> UInt64 { revise() }

    /* The process's family locations (none where Files isn't). */
    #if canImport(FileProvider)
    static var defaultFilesDomains: FamilyFilesDomains? { .shared }
    #else
    static var defaultFilesDomains: FamilyFilesDomains? { nil }
    #endif
    /* The last revision given out: an answer taken at or before it is no later than now. */
    public static func latestRevision() -> UInt64 { revisions.withLock { $0 } }

    /* A sync with the revision it ran at: taken inside the family's turn, after the sync settled. */
    public func syncRevised(_ summary: GroupSummary) async -> Revised {
        families[summary.id] = summary.name
        summaries[summary.id] = summary
        // The vault asks this sync how family records are signed again (FamilyJudge).
        await vault.useFamilyJudge(self)
        running[summary.id, default: 0] += 1
        defer { running[summary.id, default: 1] -= 1 }
        let turn = BackupTurn.current
        let revised = await exclusive(summary.id) { () -> Revised? in
            // For a pass of photo backup that was stopped as it waited nothing is asked any more, and nothing is said of the family.
            if let turn, (try? turn.mayWork()) == nil { return nil }
            // The Files location's revocation generation before the check begins: an acceptance a let-go overtook adds nothing.
            let observed = self.filesDomains?.generation(summary.id)
            return await self.revisedRun(summary, observed: observed)
        }
        guard let revised else { return Revised(state: .failed(FamilyWords.noAnswer, .noAnswer), revision: Self.latestRevision()) }
        if FamilyReleases.letsGo(revised.state) { releases.post(summary.id, revised) }
        return revised
    }

    /*
     * `body` once every earlier piece of work on the family has finished, and before any queued after it. Once begun it is the
     * family's, and goes to its end: also where a pass of photo backup began it, and is stopped meanwhile (`BackupTurn.apart`).
     */
    func exclusive<T: Sendable>(_ groupId: String, _ body: @escaping @Sendable () async -> T) async -> T {
        let previous = tails[groupId]
        let task = BackupTurn.apart {
            Task { () -> T in
                _ = await previous?.value
                return await body()
            }
        }
        tails[groupId] = Task { _ = await task.value }
        return await task.value
    }

    func exclusive<T: Sendable>(_ groupId: String, _ body: @escaping @Sendable () async throws -> T) async throws -> T {
        let turn = BackupTurn.current
        let result: Result<T, Error> = await exclusive(groupId) {
            do { try turn?.mayWork() } catch { return .failure(error) }
            do { return .success(try await body()) } catch { return .failure(error) }
        }
        return try result.get()
    }

    /* One sync's work, run inside the family's turn (`exclusive`): a join step that syncs calls it from its own turn. */
    func run(_ summary: GroupSummary) async -> FamilyState {
        let groupId = summary.id
        guard FamilyRecords.valid(groupId) else { return .failed("Please try again.") }
        unlisted[groupId] = nil
        let began = standing.refusals
        await vault.familyChecking(groupId)
        let mark = FamilyMarks.marks.beginInterval("Check family", id: FamilyMarks.marks.makeSignpostID())
        let state = await check(summary)
        if case .accepted = state { FamilyMarks.marks.endInterval("Check family", mark, "accepted") } else { FamilyMarks.marks.endInterval("Check family", mark, "not accepted") }
        if case .accepted = state { await endedAccepted(groupId, began: began) } else {
            standing.unsure(groupId)
            await vault.familyChecked(groupId, accepted: false)
        }
        return state
    }

    /* The guard the wipe hands back couldn't be stored (or read): nothing of the family was let go of, but nothing of it opens either. */
    private func wipeFailed(_ groupId: String, _ error: Error) async -> FamilyState {
        await refuse(groupId)
        return .failed(FamilyWords.error(error), .removal)
    }

    private func check(_ summary: GroupSummary) async -> FamilyState {
        let groupId = summary.id
        // Accepted but not let in: the join flow's (iOS 3), never a sync's. Nothing of the family stays open meanwhile.
        // A record on this device means the join finished (a list read before it, still saying `accepted`): synced as a member.
        if summary.state == "accepted" && records.read(userId: userId, groupId: groupId) == nil {
            // Whether this account is still in it at all: this phone may have lost its record, or the list be an old one. Only the
            // server's not-member for the family itself is an end; no answer leaves it waiting.
            do { _ = try await api.rosters(groupId, after: 0) } catch let error as GroupsAPIError where error.isNotMember {
                do { try await wipe(groupId) } catch { return await wipeFailed(groupId, error) }
                return .wiped
            } catch where endsSession(error) {
                return await failed(groupId, error)
            } catch {}
            await refuse(groupId)
            return .waiting
        }
        do {
            // First of all: it needs no answer from the server, and what follows may.
            try await finishEnd(groupId)
            try await vault.prepareLedger()
            var reset = false
            for _ in 0 ..< 2 {
                switch try await accept(groupId) {
                case .unchecked:
                    await refuse(groupId)
                    return .unchecked
                case .fork(let fork):
                    await refuse(groupId, fork: true)
                    return .fork(fork)
                case .recordReset:
                    reset = true
                    continue
                case .accepted(let chain, let pin):
                    return try await afterAcceptance(groupId, chain: chain, pin: pin, reset: reset)
                }
            }
            throw FamilyFailure(message: "This device’s saved check of the family could not be opened.")
        } catch let error as GroupsAPIError where error.isNotMember {
            do {
                try await wipe(groupId)
            } catch {
                return await wipeFailed(groupId, error)
            }
            return .wiped
        } catch {
            return await failed(groupId, error)
        }
    }

    private func failed(_ groupId: String, _ error: Error) async -> FamilyState {
        // Refused (a rollback, a race that kept losing, keys that didn't check): the ledger kept nothing of this run, and
        // nothing of the family stays open here. No answer (`transient`), a lost session or an app too old for the server
        // leaves the keys opened before as they were: the same classification decides what the screens and Files let go.
        let cause = Self.cause(of: error)
        if cause == .refusal { await refuse(groupId) }
        // A 401: kept for the app (takeEnded), which asks whether the session ended.
        if endsSession(error) { endedBy = error }
        if Offline.unanswered(error) { failedUnanswered.insert(groupId) }
        return .failed(FamilyWords.error(error), cause)
    }

    /*
     * What follows a committed acceptance, a sync's or a join's (the web's afterAccept): every family
     * folder opened from its grant, then the settings pin brought up to the acceptance with the
     * folders just opened. A pin that names another history is the hard warning.
     */
    func afterAcceptance(_ groupId: String, chain: AcceptedRosters, pin: GroupPin, reset: Bool) async throws -> FamilyState {
        let areas = try await openAreas(groupId, chain: chain)
        switch try await settle(groupId, pin: pin, chain: chain, opened: areas.compactMap(\.pinArea)) {
        case .fork(let fork):
            await refuse(groupId, fork: true)
            return .fork(fork)
        case .settled(let latest):
            // The family's details are a nicety: going without them is fine, but not-member means the family went (the wipe)
            // and a 401 that the session may have ended (handed on).
            do {
                details[groupId] = try await api.group(groupId)
            } catch let error as GroupsAPIError where error.isNotMember {
                throw error
            } catch where endsSession(error) {
                throw error
            } catch {}
            // Read with the settings the pin was just saved into: Verified by the family only when this person vouched for it.
            vouched[groupId] = (try? await vault.familyChecked(groupId)) ?? false
            return .accepted(view(groupId, chain: latest ?? chain, areas: areas.map(\.area), reset: reset))
        }
    }

    /* Whether this person vouched for the family, as the last accepted sync read it (false until one did). */
    public func familyChecked(_ groupId: String) -> Bool { vouched[groupId] ?? false }

    /* A 401 a sync met, once, for the app to treat as any request's (the session may have ended): nil when none. */
    public func takeEnded() -> (any Error)? {
        defer { endedBy = nil }
        return endedBy
    }

    /*
     * Whether the family's latest check in this process ended accepted: the one rule for changing what is kept from it on
     * the server's word. A refusal, a fork, and a check with no answer all take it back until the next accepted one.
     */
    public nonisolated func lastCheckAccepted(_ groupId: String) -> Bool { standing.has(groupId) }

    /*
     * A check (a sync's or a join's) ended accepted: what it found gone from the family goes from what is kept, and nothing before.
     * `began`: the refusals of the families' list there were before anything of it was asked for.
     */
    func endedAccepted(_ groupId: String, began: Int) async {
        let key = groupId.lowercased()
        standing.accepted(key, began: began)
        await vault.familyChecked(key, accepted: true)
        vault.sharesPending.stands(key)
        // In it, as the server and its member list say: what goes with it next is news again.
        if !leavingNow.contains(key) { Offline.leaving(family: groupId, false) }
        guard let folders = unlisted.removeValue(forKey: key), !folders.isEmpty else { return }
        for workspace in folders { try? Offline.begin(groupId, folder: workspace, for: vault.session) }
        await vault.finishKeptRemovals()
    }

    /* The chain this process last accepted for the family: the pair code is worked out over it. */
    func acceptedChain(_ groupId: String) -> AcceptedRosters? { chains[groupId] }

    func noteAccepted(_ groupId: String, _ chain: AcceptedRosters) {
        chains[groupId] = chain
        forked.remove(groupId.lowercased())
        acceptedFamilies.insert(groupId.lowercased())
    }

    /*
     * The allowlist sweep (TemporaryCopies.sweepFamily): only the copies of folders proven this
     * process to belong to a family accepted now (or shown read only after no answer) stay. Run when
     * this sync starts, after every refusal, fork or wipe, after an unreadable record goes, and
     * whenever a family's folders change. Nothing once this session ended.
     */
    func sweepCopies() {
        let keep = Set(groupsOf.filter { acceptedFamilies.contains($0.value.lowercased()) }.map(\.key))
        TemporaryCopies.sweepFamily(keeping: keep, in: temporary, session: session)
    }

    /* Every copy of these folders: this process's, and on a Mac what the Finder extension was downloading, which may have been stopped in the middle of it. */
    @discardableResult
    private func forgetCopies(_ workspaces: some Collection<String>) -> Bool {
        #if os(macOS)
        if let finder = filesDomains?.finderCopies, finder != temporary { TemporaryCopies.forgetFamily(Array(workspaces), in: finder, session: session) }
        #endif
        return TemporaryCopies.forgetFamily(Array(workspaces), in: temporary, session: session)
    }

    /* A device record nothing opens any more: its folders' rows and keys first (the sweep takes their copies), then the record. What is unsaved in them stays, and is found by their note. */
    func dropUnreadableRecord(_ groupId: String) async throws {
        let areas = await knownAreas(groupId)
        try records.noteAreas(userId: userId, groupId: groupId, areas)
        // Its copies, and any zip of it still open, go now, as every revocation's do: the sweep below
        // only cleans copies.
        forgetCopies(Array(areas))
        await vault.forgetWorkspaces(areas)
        guard await vault.rowsGone(areas) else { throw FamilyRecords.RecordsError.busy }
        records.delete(userId: userId, groupId: groupId)
        sweepCopies()
    }

    /*
     * Refused (a settings rollback, a fork, a guard that can't be stored, an unchecked chain, keys
     * that didn't check, a race that kept losing): the core opens and writes nothing of the family
     * until a chain is committed again (the web's uncommit), so no listing or queued upload goes on
     * through the chain an earlier sync committed, and nothing of it stays open here. A refusal of
     * a family found forked keeps the fork.
     */
    func refuse(_ groupId: String, fork: Bool? = nil) async {
        let key = groupId.lowercased()
        // Of a family found forked before, a refusal is only that: its end was acted on then, as a removal's is before its wipe can fail.
        let ends = fork == true
        let fork = fork ?? forked.contains(key)
        if fork { forked.insert(key) }
        ledger.uncommit(groupId: groupId, fork: fork)
        chains[groupId] = nil
        acceptedFamilies.remove(key)
        standing.ended(key)
        await vault.familyChecked(key, accepted: false)
        if ends { _ = await end(groupId) }
        await forgetOpened(groupId)
        sweepCopies()
    }

    /*
     * The family ended for this account: the server said so in this run, its member list forked in it, or an earlier end was noted and
     * read (`finishEnd`). The one place that acts on it, whoever found it: what is unsaved in the family's folders goes, then the
     * screens are told which folders they were (`FamilyEnds`). Only in folders proven the family's: opened or derived under it here, or
     * named by its record or a note. A member list's word proves none.
     * First of all the end is noted, whatever is known of it yet, so that a stop anywhere later is finished by the next check, whatever
     * the server says then. Where the phone won't write the note, the server's word is enough for this run. Only here is the note taken
     * away. Whoever signed in since is told nothing. Whether all of it is gone, and nothing that may name more was unreadable.
     * A member list that is refused is no end: the core's refusal doesn't say whether it is forged, older, or in a form this version
     * can't read. Nor is a check that only failed for now.
     */
    private func end(_ groupId: String) async -> Bool {
        // Another session's phone now: what is unsaved, and the editors open, are none of this one's. Its own check finds the end.
        guard session.stands else { return false }
        await step?("end")
        let named = records.named(userId: userId, groupId: groupId)
        var workspaces = Set(await knownAreas(groupId).map { $0.lowercased() })
        for folder in named.folders where await owned(folder, by: groupId) { workspaces.insert(folder) }
        let ended = workspaces.sorted()
        // One there that couldn't be read then may name more than is known now: it stays as it is.
        if named.end { records.noteEnd(userId: userId, groupId: groupId, ended) }
        await step?("drafts")
        let over = await vault.removeDrafts(in: ended, store: drafts) && named.all && records.endFinished(userId: userId, groupId: groupId)
        await step?("told")
        // Locked meanwhile, too: with the note gone, nothing else tells the editor that waits to open again.
        session.whileSignedIn { vault.familyEnds.post(ended, of: userId) }
        return over
    }

    /*
     * An end noted before that isn't finished goes on first, whatever the server says now: they may have been let in again. Where the
     * phone can't say whether there is one, or it can't be finished, the family is refused, and the server asked: its not-member is
     * thrown, an end by itself, and whoever asked lets go of the family on it.
     */
    func finishEnd(_ groupId: String) async throws {
        do {
            guard try records.end(userId: userId, groupId: groupId) != nil else { return }
            if await end(groupId) { return }
        } catch {}
        await refuse(groupId)
        _ = try await api.rosters(groupId, after: 0)
        throw FamilyRecords.RecordsError.busy
    }

    /* Tests only: before each step of an end and of the wipe it begins, by its name. One that never returns is HushOS stopped there. */
    var step: (@Sendable (String) async -> Void)?
    func stop(_ step: (@Sendable (String) async -> Void)?) { self.step = step }

    /*
     * The server said not-member outside a sync (a member check's own read of the member list): let
     * go of in two phases as a sync's removal is, after any sync of it; a guard the wipe can't store
     * leaves the family refused instead.
     */
    func removedNow(_ groupId: String) async -> Revised {
        await exclusive(groupId) { await self.removedInTurn(groupId) }
    }

    /* `removedNow`'s work, for a caller already in the family's turn (a manager's call that met not-member). */
    func removedInTurn(_ groupId: String) async -> Revised {
        let state: FamilyState
        do {
            try await wipe(groupId)
            state = .wiped
        } catch {
            await refuse(groupId)
            state = .failed(FamilyWords.error(error), .removal)
        }
        let revised = Revised(state: state, revision: Self.revise())
        releases.post(groupId, revised)
        return revised
    }

    /* The family folders this process or the device record knows of. */
    /*
     * Everything opened of a family goes (a fork, a refusal, a guard that couldn't be stored): its
     * rows and keys, and the plaintext copies opened from it, by every folder of it this phone knows,
     * the device record's included, not only those this session listed. The sealed rows in the mirror stay.
     */
    func forgetOpened(_ groupId: String) async {
        let areas = await knownAreas(groupId)
        await vault.forgetWorkspaces(areas, rows: false)
        forgetCopies(areas)
    }

    /*
     * The family folders this process or the device record knows of, that may be let go of with the
     * family: never one proven another family's (derived under it, seen this process) or this
     * account's own drive, whatever a member list or a saved record names. A roster's word alone
     * clears nothing.
     */
    func knownAreas(_ groupId: String) async -> [String] {
        let key = groupId.lowercased()
        let known = groupsOf.filter { $0.value.lowercased() == key }.map(\.key)
        var out: [String] = []
        // A record an earlier version wrote names folders on a member list's word alone (a received share's maybe): hints, never
        // let go of with the family (FamilyRecords.Row.ownedAreas).
        for area in Set((known + (areasOf[groupId] ?? []) + (records.read(userId: userId, groupId: groupId)?.ownedAreas ?? [])).map { $0.lowercased() }) {
            if await owned(area, by: groupId) { out.append(area) }
        }
        return out.sorted()
    }

    /* Whether a folder may be let go of with `groupId`: never one proven another family's, never the own drive. */
    private func owned(_ area: String, by groupId: String) async -> Bool {
        if let owner = groupsOf[area.lowercased()], owner.lowercased() != groupId.lowercased() { return false }
        return await vault.mayForget(area, with: groupId)
    }

    /*
     * The folders a device record keeps after an acceptance: every one it already holds (a folder
     * leaves the record only once its copies are forgotten, in openAreas) and those of the chain's
     * proven this family's. Merged, never replaced: after a relaunch nothing is proven yet.
     */
    func keptAreas(_ groupId: String, of chainAreas: [String]) -> [String] {
        let held = records.read(userId: userId, groupId: groupId)?.ownedAreas ?? []
        return Array(Set((held + provenAreas(groupId, of: chainAreas)).map { $0.lowercased() })).sorted()
    }

    /* The folders a device record keeps for `groupId`: of the chain's, only those proven this family's (opened under it). */
    func provenAreas(_ groupId: String, of chainAreas: [String]) -> [String] {
        let key = groupId.lowercased()
        let proven = Set(((areasOf[groupId] ?? []) + groupsOf.filter { $0.value.lowercased() == key }.map(\.key)).map { $0.lowercased() })
        return chainAreas.filter { proven.contains($0.lowercased()) }.sorted()
    }

    /* A request that got no answer, the settings route's included: nothing was refused, so nothing is taken away. */
    public static func unanswered(_ error: Error) -> Bool {
        // Cancelled: nobody refused anything either.
        if ErrorWords.isCancellation(error) { return true }
        if let error = error as? GroupsAPIError { return error.status == 0 }
        if case DriveAPIError.transport = error { return true }
        if error is CatchingUp { return true }
        if case AuthError.message(let text) = error, text == AuthError.unreachable { return true }
        if let error = error as? URLError, error.code != .cancelled { return true }
        return false
    }

    // MARK: Acceptance

    enum Acceptance {
        case unchecked
        case fork(FamilyFork)
        case recordReset
        case accepted(AcceptedRosters, GroupPin)
    }

    /*
     * One acceptance (the web's acceptServed): the settings read first, so the ledger holds
     * their pin as a mark; the record continued from its roster version; a chain that doesn't
     * continue it fetched again from version 1 **with the same record**, so the record's own pin
     * stays a mark whatever settings the server serves. A run another acceptance overtook
     * (`Overtaken`) is read again quietly, three times; then the server is said to be serving an
     * older member list. The family guard this phone holds goes in as one more mark (read afresh
     * for every call), and the guard an acceptance hands back is stored before anything else of it
     * (docs/optional-verification.md 2.8): a crash after it leaves the guard at or above the record,
     * never below. The record is written only from a committed acceptance, after the guard, and
     * never over one at a later roster version. A list that names keys of this account's the phone
     * doesn't know is judged again with the ones the server has now, before anything of it is
     * stored: they may be from another device, and the record keeps what it says of them.
     */
    func accept(_ groupId: String) async throws -> Acceptance {
        var overtaken = 0
        while true {
            // Each time: the end that made this ask again may not be finished.
            try await finishEnd(groupId)
            // Before anything is read or asked: an end another process finds from here on is newer than what this check will hear.
            let asked = drafts.generation
            let pinned = try await vault.familyPin(groupId, look: true)
            let row = records.read(userId: userId, groupId: groupId)
            if row == nil && pinned == nil { return .unchecked }
            var me = try await vault.ownIdentities()
            let checkedAt = Self.checkTime(now())
            var served = try await fetchServed(groupId, after: row?.rosterVersion ?? 0)
            // The write barrier (the web worker's guard owed): raised before the core commits, so no write into the
            // family seals under this acceptance until its guard is stored; let go of if nothing commits.
            let debt = await vault.oweFamilyGuard(groupId)
            let answer: ServedAcceptance
            // The guard of what the core committed before a second look that failed: owed as after any other failure.
            var committed: (guardPin: GroupPin, history: PinHistory)?
            do {
                var first = try ledger.acceptServed(me: me, groupId: groupId, record: row?.envelope, served: served,
                                                    guard: try await vault.heldFamilyGuard(groupId), checkedAt: checkedAt)
                if case .fetchFromVersionOne = first {
                    served = try await fetchServed(groupId, after: 0)
                    first = try ledger.acceptServed(me: me, groupId: groupId, record: row?.envelope, served: served,
                                                    guard: try await vault.heldFamilyGuard(groupId), checkedAt: checkedAt)
                }
                if case .accepted(let chain, _, _, let guardPin) = first, !chain.ownEntryWrongAt().isEmpty, chain.ownEntryWrongAt() != wrongAsServed[groupId] {
                    if let guardPin { committed = (guardPin, try chain.pinHistory()) }
                    _ = try await vault.servedIdentityKeys()
                    try await vault.prepareLedger()
                    me = try await vault.ownIdentities()
                    first = try ledger.acceptServed(me: me, groupId: groupId, record: row?.envelope, served: served,
                                                    guard: try await vault.heldFamilyGuard(groupId), checkedAt: checkedAt)
                    if case .accepted(let chain, _, _, _) = first { wrongAsServed[groupId] = chain.ownEntryWrongAt() }
                }
                answer = first
            } catch {
                if let committed { await vault.familyGuardLeft(debt, committed.guardPin, of: committed.history) } else { await vault.familyGuardKept(debt) }
                throw error
            }
            if case .accepted = answer {} else { await vault.familyGuardKept(debt) }
            switch answer {
            case .accepted(let chain, let record, let pin, let guardPin):
                // Its folders are held as family folders whatever follows: a guard that can't be stored refuses the family (the
                // core then opens none of them) and the barrier holds writes into them, never taken as personal. Only for the
                // barrier: a roster's word never makes a folder this family's to show or clear (route 25 and checkId do).
                await vault.holdAsFamilyWorkspaces(Array(chain.areaKeys().keys), of: groupId)
                // A guard that can't be stored stops everything of this acceptance, and the barrier stays raised until a
                // stored guard covers it; one with nothing new to store (the held guard covers it) releases it.
                if let guardPin {
                    do {
                        try await vault.keepFamilyGuard(groupId, guardPin, of: chain.pinHistory())
                    } catch {
                        try await vault.familyGuardLeft(debt, guardPin, of: chain.pinHistory())
                        throw error
                    }
                }
                await vault.familyGuardKept(debt)
                // What it held and the folders proven this family's (opened under it before): a roster's word never names
                // another's for cleanup, and nothing it held is let go of here.
                let areas = keptAreas(groupId, of: Array(chain.areaKeys().keys))
                let stands = try await vault.drafts(drafts, stand: asked, in: Array(chain.areaKeys().keys))
                do {
                    try records.put(userId: userId, groupId: groupId, FamilyRecords.Row(envelope: record, rosterVersion: chain.roster().rosterVersion, areas: areas,
                                                                                        areasProven: true),
                                    standing: stands)
                } catch is FamilyRecords.Ended {
                    // The answer is older than the end: nothing of it stays, and the server is asked again.
                    ledger.uncommit(groupId: groupId, fork: forked.contains(groupId.lowercased()))
                    overtaken += 1
                    if overtaken >= 3 { throw FamilyFailure(message: servedRaceMessage(split: false)) }
                    continue
                }
                noteAccepted(groupId, chain)
                return .accepted(chain, pin)
            case .fork(let of, let version, let sides):
                return .fork(Self.fork(of: of, version: version, sides: sides))
            case .recordUnreadable:
                try await dropUnreadableRecord(groupId)
                return .recordReset
            case .overtaken(let split):
                overtaken += 1
                if overtaken >= 3 { throw FamilyFailure(message: servedRaceMessage(split: split)) }
            case .fetchFromVersionOne:
                throw FamilyFailure(message: "The server sent this family’s member list inconsistently.")
            }
        }
    }

    /* Route 5 from `after` to the head, a page at a time; pages that disagree on the first keys are refused. */
    func fetchServed(_ groupId: String, after: UInt64) async throws -> ServedChain {
        var rosters: [SignedGroupStatement] = []
        var signerKeys: [String: String] = [:]
        var last: RosterPage?
        var cursor = Int(after)
        for _ in 0 ..< 64 {
            let page = try await api.rosters(groupId, after: cursor)
            if let last, last.firstKeys != page.firstKeys {
                throw FamilyFailure(message: "The server sent this family’s member list inconsistently.")
            }
            rosters += try page.rosters.map { try $0.signed() }
            signerKeys.merge(page.signerKeys) { _, new in new }
            last = page
            guard let next = page.next else { break }
            guard next > cursor else { throw FamilyFailure(message: "The server sent a member list page twice.") }
            cursor = next
        }
        guard let last, last.next == nil else { throw FamilyFailure(message: "This family’s member list is too long to load.") }
        return ServedChain(
            after: after,
            firstKeys: GroupPublicKey(ed25519PublicKey: last.firstKeys.ed25519PublicKey, mlDsaPublicKey: last.firstKeys.mlDsaPublicKey),
            rosters: rosters, successions: try last.successions.map { try $0.signed() }, signerKeys: signerKeys
        )
    }

    // MARK: Family folders

    struct OpenedFolder {
        var area: FamilyArea
        var pinArea: OpenedArea?
    }

    /*
     * Every family folder route 25 lists for the family, opened in the ledger as the web's worker
     * opens it (`open_family_area`, Core 6): this account's self-grant when it is at the folder's
     * current version, else the area grant through its granter's keys from route 6 (the identity
     * it was sealed to is opened by the ledger, under the account root). A self-grant the ledger
     * wraps from a current grant is stored (route 23), so the folder keeps opening after its
     * granter's identity is gone. The key never leaves the ledger. Then the top folder is listed
     * through the ledger, which counts a folder as rooted only once it opened that itself. A
     * folder that doesn't open says "Couldn't check this folder's keys", as the web's row.
     */
    func openAreas(_ groupId: String, chain: AcceptedRosters) async throws -> [OpenedFolder] {
        let spaces = try await passSpaces()
        guard let space = spaces.first(where: { $0.space.kind == "group" && $0.space.groupId?.lowercased() == groupId.lowercased() }) else { return [] }
        // Only folders whose ids are derived under this family count as its own: never the personal drive, never another family's.
        let family = space.areas.filter { area in
            guard let seed = area.idSeed else { return false }
            return (try? checkId(kind: .workspace, scopeId: groupId, seed: seed, id: area.workspaceId)) != nil
        }
        let proven = family.map { $0.workspaceId.lowercased() }.sorted()
        // A folder the family no longer lists (deleted elsewhere, maybe while the app was closed): its rows, keys and copies
        // go before anything lets go of the tie between it and the family, so no plaintext of it outlives the last place a
        // cleanup would find it. An ended session forgets nothing, and so lets go of nothing.
        let row = records.read(userId: userId, groupId: groupId)
        var dropped: [String] = []
        for area in Set(((areasOf[groupId] ?? []) + (row?.ownedAreas ?? [])).map { $0.lowercased() }) where !proven.contains(area) {
            if await owned(area, by: groupId) { dropped.append(area) }
        }
        // What was kept from a folder the family no longer lists goes with it, by the list itself: one listed but not proven
        // just now is no verdict on a copy.
        let listed = Set(space.areas.map { $0.workspaceId.lowercased() })
        // Noted only: this check may still find the family shown differently, or get no answer (endedAccepted).
        unlisted[groupId.lowercased()] = Offline.workspaces(ofFamily: groupId).union(dropped).subtracting(listed)
        var forgotten: Set<String> = []
        if !dropped.isEmpty {
            await vault.forgetWorkspaces(dropped)
            let rowsGone = await vault.rowsGone(dropped)
            if forgetCopies(dropped), rowsGone { forgotten = Set(dropped) }
        }
        areasOf[groupId] = family.map(\.workspaceId)
        await note(family.map(\.workspaceId), of: groupId)
        // The record keeps what it held and the folders proven this family's now, less those just forgotten: merged, never
        // replaced, so a folder deleted while the app was closed is still found after a relaunch.
        // An earlier version's record is rewritten with the proven folders alone: its other areas were a member list's word.
        if let row {
            let kept = Array(Set(row.ownedAreas.map { $0.lowercased() } + proven)).filter { !forgotten.contains($0) }.sorted()
            // Passed on: folders whose ids couldn't be kept are not opened, so no copy of them is made either.
            if kept != row.ownedAreas.map({ $0.lowercased() }).sorted() || row.areasProven != true,
               !(try records.put(userId: userId, groupId: groupId, FamilyRecords.Row(envelope: row.envelope, rosterVersion: row.rosterVersion, areas: kept,
                                                                                     areasProven: true))) {
                throw FamilyRecords.RecordsError.busy
            }
        }
        // The family's folders changed: only the copies of folders proven a family's accepted now stay.
        sweepCopies()
        let served = try await fetchIdentities(groupId)
        identities[groupId] = served
        let keyVersion = try await vault.accountKeyVersion()
        var out: [OpenedFolder] = []
        for area in family {
            // The top folder is set only once it proved to be this area's own (below): a refused one is never handed out.
            var folder = OpenedFolder(area: FamilyArea(workspaceId: area.workspaceId, root: nil, rotating: area.rotation != nil, rotation: area.rotation,
                                                       changeSeq: area.changeSeq))
            do {
                guard let seed = area.idSeed else {
                    out.append(folder)
                    continue
                }
                var grant: ServedAreaGrant?
                // Without this account's identity at the grant's key version the grant cannot open, and a
                // grant or granter key that doesn't decode opens nothing either: the self-grant still may, as on
                // the web. No answer while the identity history is read leaves things as they were.
                if let row = area.grant, let envelope = try? base64urlDecode(value: row.envelope) {
                    var holder: IdentityEnvelope?
                    do {
                        holder = try await vault.identityEnvelope(atKeyVersion: row.granteeKeyVersion)
                    } catch where Self.transient(error) {
                        throw error
                    } catch {
                        holder = nil
                    }
                    if let holder {
                        // The granter's keys only when route 6 serves their identity: an account gone serves none.
                        let granter = memberIdentity(row.granterUserId, in: groupId)
                        grant = ServedAreaGrant(
                            envelope: envelope, workspaceKeyVersion: row.workspaceKeyVersion,
                            granteeKeyVersion: row.granteeKeyVersion, granterUserId: row.granterUserId, rosterVersion: row.rosterVersion,
                            rosterDigest: row.rosterDigest,
                            granterMlDsaPublicKey: granter.flatMap { try? base64urlDecode(value: $0.identity.mlDsaPublicKey) },
                            granterHistory: granter.map { SignerHistory(served: $0.identity.served, links: $0.links) },
                            holder: holder
                        )
                    }
                }
                let opened = try ledger.openFamilyArea(
                    groupId: groupId,
                    area: ServedArea(workspaceId: area.workspaceId, idSeed: seed, servedVersion: area.workspaceKeyVersion,
                                     grant: grant, selfGrant: area.selfGrant?.grant),
                    accountKeyVersion: keyVersion
                )
                if let own = opened.selfGrantToStore {
                    do {
                        try await api.putSelfGrant(groupId, workspaceId: area.workspaceId, grant: own)
                    } catch let error as GroupsAPIError where error.isNotMember {
                        throw error
                    } catch {
                        // `area-moved` or no answer: the folder is open now; the next sync wraps the current key again.
                    }
                }
                folder.area.opened = true
                folder.pinArea = opened.opened.pinArea
                if let root = area.root {
                    // The area's own top folder or nothing: a server naming a folder of another workspace (this account's own
                    // drive, another family's) or one inside the area is the family's Couldn't check, never opened by its own
                    // workspace's key path, checked before any cache is touched.
                    guard Self.isAreaRoot(root, of: area.workspaceId) else { throw FamilyFailure(message: "Couldn’t check this folder’s keys") }
                    let item = try await vault.openListed(root)
                    folder.area.root = root
                    folder.area.name = item.name
                    folder.area.rootListed = root.parentKeyEpoch == areaWriteVersion(chain: chain, workspaceId: area.workspaceId)
                }
                folder.area.write = Self.write(reason: opened.opened.reason, rootListed: folder.area.rootListed, root: folder.area.root != nil)
            } catch let error as GroupsAPIError where error.isNotMember {
                throw error
            } catch where Self.transient(error) {
                // No answer, or a busy or failing server (the identity history): nothing was refused, so the sync leaves things as they were.
                throw error
            } catch {
                // The row says "Couldn't check this folder's keys", as the web's does; nothing of it opens.
                folder.area.root = nil
                folder.area.name = nil
                folder.area.write = .readOnly
            }
            topOf[folder.area.workspaceId.lowercased()] = folder.area.root?.id
            out.append(folder)
        }
        return out
    }

    /* A family area's top folder: a folder of that very workspace, at its top (no parent, or the workspace itself). */
    static func isAreaRoot(_ root: NodeView, of workspaceId: String) -> Bool {
        root.workspaceId.lowercased() == workspaceId.lowercased() && root.isFolder
            && (root.parentId == nil || root.parentId?.lowercased() == workspaceId.lowercased())
    }

    /* A member's identity and links as route 6 served them, by user id in any case; none when it served none. */
    private func memberIdentity(_ userId: String, in groupId: String) -> (identity: MemberIdentity.Identity, links: [IdentityLink])? {
        guard let member = identities[groupId]?[userId.lowercased()], let identity = member.identity else { return nil }
        return (identity, member.links)
    }

    /* As the web's areaWrite: what the ledger found, and whether the top folder opened at the latest version. */
    static func write(reason: AreaBlock?, rootListed: Bool, root: Bool) -> AreaWrite {
        if reason == .noGrantAtLatest { return .readOnly }
        if reason == .serverBehind || reason == .serverAhead { return .keysChanged }
        if rootListed { return .writable }
        return root ? .keysChanged : .readOnly
    }

    /* Route 6, every page: each member's identity and links, by lowercase user id. One it didn't answer for is left out, as if never served. */
    func fetchIdentities(_ groupId: String) async throws -> [String: MemberIdentity] {
        var out: [String: MemberIdentity] = [:]
        var after: String?
        for _ in 0 ..< 64 {
            let page = try await api.identities(groupId, after: after)
            for member in page.identities where member.answered { out[member.userId.lowercased()] = member }
            guard let next = page.next else { return out }
            after = next
        }
        throw FamilyFailure(message: "This family has too many members to load.")
    }

    // MARK: The settings pin

    enum Settled {
        case settled(AcceptedRosters?)
        case fork(FamilyFork)
    }

    /*
     * The settings pin brought up to the acceptance (the web's settlePin): never lower, compare
     * and set, and areas only from grants opened here. When the stored pin is ahead or names
     * another history, or another device saved meanwhile, the family is accepted again with the
     * settings read anew, and only that acceptance's pin is saved; four tries, as the web. The
     * only `next` is an acceptance's pin, with its own chain's history, so a pin another device
     * saved meanwhile is never lost unless that chain holds it; the only opened areas are the
     * ledger's.
     */
    func settle(_ groupId: String, pin accepted: GroupPin, chain: AcceptedRosters, opened: [OpenedArea]) async throws -> Settled {
        let checked = chain.checked()
        var pin = accepted
        var history = try chain.pinHistory()
        var latest: AcceptedRosters?
        for _ in 0 ..< 4 {
            let current = try await vault.familyPin(groupId, look: true)
            if case .merged(let merged) = try mergePin(groupId: groupId, current: current, next: pin, history: history, opened: opened) {
                if !pinAhead(current: current, next: merged) { return .settled(latest) }
                if try await vault.saveGroupPin(groupId, over: current, merged, checked: checked, now: Self.checkTime(now())) { return .settled(latest) }
            }
            // Behind, a conflict, or a save another device won: accept again against what is stored now.
            switch try await accept(groupId) {
            case .fork(let fork): return .fork(fork)
            case .accepted(let chain, let next):
                pin = next
                history = try chain.pinHistory()
                latest = chain
            case .recordReset, .unchecked:
                throw FamilyFailure(message: "This device’s saved check of the family could not be opened.")
            }
        }
        throw FamilyFailure(message: "This is changing somewhere else. Try again.")
    }

    // MARK: Not a member

    /*
     * Only after a 404 `not-member`: the ledger's chain and keys, the device record and the
     * folders opened here go. **The settings pin and the family guard stay**: if the family comes
     * back (a server that said not-member to erase a warning, then served settings without the pin
     * and a fresh invitation), they are still marks, and first use is refused. Nothing goes until
     * the core let go of the family, which waits for the guard it hands back to be stored; a guard
     * that can't be stored or read throws, and nothing is deleted.
     */
    func wipe(_ groupId: String) async throws {
        let areas = await knownAreas(groupId)
        guard await end(groupId) else { throw FamilyRecords.RecordsError.busy }
        await step?("note")
        // Noted on the disk before the core lets go, so a stop anywhere after it leaves nothing of it kept; without the note
        // the family isn't let go of yet. Another session's phone now: its kept files are none of this one's.
        do { try Offline.begin(groupId, name: families[groupId], for: vault.session) } catch is Offline.KeepEnded {} catch { throw FamilyRecords.RecordsError.busy }
        await step?("core")
        do {
            guard try await forgetInCore(groupId) else {
                Offline.withdraw(groupId, for: vault.session)
                return
            }
        } catch {
            Offline.withdraw(groupId, for: vault.session)
            throw error
        }
        // Its folders' rows, keys and copies first, then the record that ties them to the family: a stop in between leaves
        // the record, and the next cleanup finds them again.
        await step?("folders")
        await vault.forgetWorkspaces(areas)
        forgetCopies(areas)
        await step?("kept")
        await vault.finishKeptRemovals()
        guard await vault.rowsGone(areas), vault.sharesPending.end(areas, of: groupId) else { throw FamilyRecords.RecordsError.busy }
        // A manager's calls kept for the family go with it, before the record: nothing of it is sent again.
        await step?("calls")
        try records.outboxDeleteAll(userId: userId, groupId: groupId)
        await step?("record")
        records.delete(userId: userId, groupId: groupId)
        identities[groupId] = nil
        details[groupId] = nil
        areasOf[groupId] = nil
        chains[groupId] = nil
        forked.remove(groupId.lowercased())
        acceptedFamilies.remove(groupId.lowercased())
        standing.ended(groupId)
        await vault.familyChecked(groupId, accepted: false)
        sweepCopies()
    }

    // MARK: Verdicts

    /*
     * Who may have written what the family's folders hold, as the core's group verdicts take
     * them (the web's groupWriters): every member route 6 serves, each with this person's
     * version 3 pin of them, verified or first-seen, and where it came from, and the personal keys
     * of everyone they checked. A first-seen pin (let in without words) is no check of this
     * person's own: it goes as the family's word (`trustedVia` the family), so keys the member list
     * puts in its place are a key conflict, and what agrees with it reads as the family's word
     * does. Built from the current trust set at every judgement, so a pin saved or checked since
     * is never judged by the one before. This account's own records go by its own keys.
     */
    func groupWriters(_ served: [String: MemberIdentity], signers: TrustedSigners, pins: [String: ContactPin], groupId: String) -> [GroupWriter] {
        // `pins`: judgingPins(), never the settings' own (a pin another device saved that this phone's guard didn't accept).
        let me = userId.lowercased()
        func pinned(_ id: String) -> WriterPin? {
            guard let pin = pins[id.lowercased()], let digest = pin.mlDsaPublicKeyHash else { return nil }
            let trust = pin.trust
            guard trust == .verified || trust == .seen else { return nil }
            return WriterPin(keyVersion: pin.keyVersion, encryptionPublicKey: pin.encryptionPublicKey, signingPublicKey: pin.signingPublicKey,
                             mlDsaPublicKeyHash: digest, trustedVia: trust == .seen ? groupId : pin.trustedVia)
        }
        func personal(_ id: String) -> TrustedKeys? { id.lowercased() == me ? nil : signers.trusted(Signer(id: id)) }
        var out: [String: GroupWriter] = [:]
        for (id, member) in served {
            out[id] = GroupWriter(userId: member.userId, pinned: pinned(id), served: member.identity?.served,
                                  links: member.identity == nil ? nil : member.links, personal: personal(id),
                                  // From this answer alone, kept nowhere: said wrongly once, it is right next time.
                                  gone: member.identity == nil)
        }
        for id in signers.keys.keys where out[id] == nil && id != me {
            out[id] = GroupWriter(userId: id, pinned: pinned(id), served: nil, links: nil, personal: personal(id))
        }
        return Array(out.values)
    }

    /*
     * The pins every judgement goes by: as this phone's contact guard allows them (Vault.effectivePins,
     * 2.8). A pin another device saved with keys the guard doesn't hold vouches for nothing, and the
     * guard's keys stand in (never verified), so the member list is compared with keys this phone
     * accepted, both for an item's mark and for what a write of it is judged to be. Throws when the
     * guard can't be read.
     */
    func judgingPins() async throws -> [String: ContactPin] {
        Dictionary(try await vault.effectivePins().map { ($0.userId.lowercased(), $0) }, uniquingKeysWith: { a, _ in a })
    }

    /* Who lines can name: this account, its checked contacts, pins on a family's word, and route 3's members (D10). */
    private func names(_ groupId: String, pins: [String: ContactPin]) -> FamilyNames {
        var checked: [String: String] = [:]
        var vouched: [String: FamilyNames.Vouched] = [:]
        for (id, pin) in pins where pin.verified {
            checked[id] = pin.name.isEmpty ? pin.email : pin.name
            if let via = pin.trustedVia { vouched[id] = .init(name: pin.name, email: pin.email, family: families[via] ?? "a family") }
        }
        var members: [String: FamilyNames.Member] = [:]
        for member in details[groupId]?.members ?? [] { members[member.userId.lowercased()] = .init(name: member.name, email: member.email) }
        return FamilyNames(userId: userId, checked: checked, vouched: vouched, family: families[groupId] ?? "the family", members: members)
    }

    /*
     * Each item's mark and Info lines: its name and current version judged by the family's member
     * list (others' records) and this account's own keys (its own), then said as the web says them
     * (FamilyLines). Without the writers or the reader every record is "Couldn't check", never clean.
     */
    public func verdicts(of nodes: [NodeView], groupId: String) async -> [FamilyVerdict] {
        guard let served = identities[groupId], let signers = try? await vault.signers(), let reader = try? await reader(),
              let pins = try? await judgingPins() else {
            return nodes.map { _ in .unchecked }
        }
        let writers = groupWriters(served, signers: signers, pins: pins, groupId: groupId)
        let names = names(groupId, pins: pins)
        let checked = familyChecked(groupId)
        return nodes.map { node in
            var judged = [judge(Self.metadataRecord(of: node), .metadata, groupId: groupId, reader: reader, writers: writers)]
            if !node.isFolder, let current = node.currentVersion {
                judged.append(judge(Self.versionRecord(current, of: node), .version, groupId: groupId, reader: reader, writers: writers))
            }
            if !checked { judged = judged.map { Self.asFirstUse($0, groupId: groupId) } }
            return Self.verdict(judged, names: names, groupId: groupId)
        }
    }

    /*
     * A family file's versions as the versions list shows them: each judged with the file's name record, as
     * the row's verdict is with its current version, so an earlier version is never judged by this person's
     * own contacts alone (who would not know the family's members): under the key that opens it and at that key's epoch. One that
     * isn't confirmed to have been there when its key ended couldn't be checked, whoever signed it.
     */
    public func verdicts(of versions: [VersionListView], in node: NodeView, groupId: String) async -> [FamilyVerdict] {
        guard let served = identities[groupId], let signers = try? await vault.signers(), let reader = try? await reader(),
              let pins = try? await judgingPins() else {
            return versions.map { _ in .unchecked }
        }
        let writers = groupWriters(served, signers: signers, pins: pins, groupId: groupId)
        let names = names(groupId, pins: pins)
        let checked = familyChecked(groupId)
        let name = judge(Self.metadataRecord(of: node), .metadata, groupId: groupId, reader: reader, writers: writers)
        return versions.map { version in
            let row = version.toRead(of: node)
            let read = try? ledger.versionRead(groupId: groupId, reader: reader, writers: writers, version: row, keyEpoch: node.keyEpoch, cache: nil, halves: nil)
            let verdict = read.flatMap { version.unsure != true && $0.confirmed && $0.content != nil ? $0.verdict : nil }
            var judged = [name, Self.judged(verdict, .version, signer: row.version.signer, origin: row.version.rekey?.origin.signerId)]
            if !checked { judged = judged.map { Self.asFirstUse($0, groupId: groupId) } }
            return Self.verdict(judged, names: names, groupId: groupId)
        }
    }

    public func verdict(of node: NodeView, groupId: String) async -> FamilyVerdict {
        await verdicts(of: [node], groupId: groupId)[0]
    }

    // MARK: Writes

    /*
     * The form a family folder record is signed again with when a write carries it over (a
     * rename's name, a copy, a replacement's name): the core's `copy_form` over the committed
     * chain, with this account's records by its own keys and everyone else's by the member list.
     * Verified stays ordinary, saved from a link stays saved, anything else (a former member, keys
     * that don't match, someone nobody checked) is re-sealed; unchecked refuses.
     */
    public func mayShare(in workspaceId: String) async -> Bool {
        guard let groupId = groupsOf[workspaceId.lowercased()], let chain = acceptedChain(groupId) else { return false }
        return chain.mayShare(userId: userId.lowercased())
    }

    public func manages(in workspaceId: String) async -> Bool? {
        guard let groupId = groupsOf[workspaceId.lowercased()], let chain = acceptedChain(groupId) else { return nil }
        return chain.roster().members.contains { $0.userId.lowercased() == userId.lowercased() && $0.status == .active && $0.roles.contains(.members) }
    }

    public func mayShareNow(in workspaceId: String) async throws -> Bool {
        guard let groupId = groupsOf[workspaceId.lowercased()], let summary = summaries[groupId] else { return false }
        switch await sync(summary) {
        case .accepted(let view): return view.mayShare
        case .failed(let words, _): throw FamilyFailure(message: words)
        default: return false
        }
    }

    public func prior(of record: ServedRecord, in workspaceId: String) async throws -> Integrity {
        guard let (groupId, writers) = try await judgingWriters(in: workspaceId) else { throw FamilyFailure(message: Provenance.couldNotCheck) }
        return try ledger.copyForm(groupId: groupId, reader: try await reader(), writers: writers, record: record, cache: nil, halves: nil)
    }

    public func keyChangePrior(of record: ServedRecord, in workspaceId: String) async throws -> Integrity {
        guard let (groupId, writers) = try await judgingWriters(in: workspaceId) else { throw FamilyFailure(message: Provenance.couldNotCheck) }
        return try ledger.keyChangePrior(groupId: groupId, reader: try await reader(), writers: writers, record: record, cache: nil, halves: nil)
    }

    /* The family of a folder, and who may have written what it holds; nil while its members aren't known. */
    func judgingWriters(in workspaceId: String) async throws -> (groupId: String, writers: [GroupWriter])? {
        guard let groupId = groupsOf[workspaceId.lowercased()], let served = identities[groupId] else { return nil }
        let signers = try await vault.signers()
        return (groupId, groupWriters(served, signers: signers, pins: try await judgingPins(), groupId: groupId))
    }

    /* The family of a folder checked again, for an upload waiting out a key change there. */
    public func recheck(_ workspaceId: String) async {
        guard let groupId = groupsOf[workspaceId.lowercased()], let summary = summaries[groupId] else { return }
        // A check still running (another waiting upload's) is the one this waits for; a finished one is not asked again.
        if running[groupId, default: 0] > 0, let tail = tails[groupId] {
            _ = await tail.value
            return
        }
        _ = await sync(summary)
    }

    /*
     * A record as this person may read it in a family taken on first use (the web's asFirstUse,
     * docs/optional-verification.md 2.6): nobody checked the member list, so what it vouches for
     * reads `seen`, as a first-seen contact's work does, never "Verified by" the family. A verdict
     * from this person's own verified pin (no `via`) stays verified.
     */
    static func asFirstUse(_ record: FamilyJudged, groupId: String) -> FamilyJudged {
        func seen(_ verdict: GroupVerdict, _ via: String?) -> GroupVerdict {
            verdict == .verified && via?.lowercased() == groupId.lowercased() ? .seen : verdict
        }
        var note = record.note
        if let held = note { note = RekeyNote(writer: held.writer, by: held.by, integrity: seen(held.integrity, held.via), bound: held.bound, via: held.via) }
        return FamilyJudged(record: record.record, verdict: seen(record.verdict, record.via), via: record.via, signer: record.signer, note: note)
    }

    /* The web's issues, mark and Info lines over the judged records. */
    static func verdict(_ judged: [FamilyJudged], names: FamilyNames, groupId: String) -> FamilyVerdict {
        let issues = FamilyLines.issues(judged)
        let rekeyed = FamilyLines.rekeyed(judged, names)
        return FamilyVerdict(
            mark: FamilyLines.mark(issues, names),
            changedBy: issues.first.map { (FamilyLines.changedByLabel($0), FamilyLines.changedByWords($0, names)) },
            writtenBy: issues.isEmpty ? rekeyed.writtenBy : nil,
            replacedBy: rekeyed.replacedBy,
            verifiedBy: FamilyLines.vouched(judged, issues: issues, groupId: groupId) ? "Verified by \(names.family)" : nil,
            seen: FamilyLines.seenWriter(judged, issues: issues, names: names),
            maker: FamilyLines.maker(judged, issues: issues, names: names)
        )
    }

    func reader() async throws -> RecordReader {
        let all = try await vault.allIdentities()
        guard let current = all.first else { throw FamilyFailure(message: Provenance.couldNotCheck) }
        return RecordReader(userId: userId, keys: TrustedKeys(
            current: try base64urlDecode(value: current.signingPublicKey),
            retired: try all.dropFirst().map { try base64urlDecode(value: $0.signingPublicKey) }
        ))
    }

    private func judge(_ record: ServedRecord, _ kind: FamilyRecordKind, groupId: String, reader: RecordReader, writers: [GroupWriter]) -> FamilyJudged {
        let verdict = try? ledger.recordVerdict(groupId: groupId, reader: reader, writers: writers, record: record, cache: nil, halves: nil)
        return Self.judged(verdict, kind, signer: record.signer, origin: record.rekey?.origin.signerId)
    }

    /* `verdict`: nil where it couldn't be told. `origin`: who wrote it, where a key change signed it again. */
    private static func judged(_ verdict: RecordVerdict?, _ kind: FamilyRecordKind, signer: String?, origin: String?) -> FamilyJudged {
        switch verdict {
        case nil:
            FamilyJudged(record: kind, verdict: .unchecked, via: nil, signer: signer, note: nil)
        case .signed(let integrity):
            FamilyJudged(record: kind, verdict: integrity.verdict, via: integrity.via, signer: signer, note: nil)
        case .rekeyed(let rekeyed):
            // A re-keyed record's verdict is its origin's; its own signer is the re-keyer.
            FamilyJudged(record: kind, verdict: rekeyed.origin.verdict, via: rekeyed.origin.via, signer: signer,
                         note: RekeyNote(writer: origin, by: signer, integrity: rekeyed.rekeyer.verdict, bound: rekeyed.bound, via: rekeyed.rekeyer.via))
        }
    }

    /* Present but unreadable is a signature that cannot hold, as the web reads it. */
    static func signature(_ value: String?) -> Data? {
        guard let value else { return nil }
        return (try? base64urlDecode(value: value)) ?? Data()
    }

    static func rekey(_ view: RekeyView?) -> ServedRekey? {
        guard let view else { return nil }
        return ServedRekey(
            origin: ServedOrigin(envelope: (try? base64urlDecode(value: view.origin.envelope)) ?? Data(), signerId: view.origin.signer?.id,
                                 signature: signature(view.origin.signature), keyEnvelope: (try? base64urlDecode(value: view.origin.keyEnvelope)) ?? Data()),
            signature: signature(view.signature) ?? Data()
        )
    }

    static func metadataRecord(of node: NodeView) -> ServedRecord {
        ServedRecord(
            statement: .metadata(statement: MetadataStatement(workspaceId: node.workspaceId, nodeId: node.id, kind: node.isFolder ? .folder : .file,
                                                              metadataVersion: node.metadataVersion)),
            keyEpoch: node.keyEpoch, envelope: (try? base64urlDecode(value: node.metadataEnvelope)) ?? Data(),
            signer: node.metadataSigner?.id, signature: signature(node.metadataSignature), rekey: rekey(node.metadataRekey)
        )
    }

    static func versionRecord(_ version: VersionView, of node: NodeView) -> ServedRecord {
        ServedRecord(
            statement: .version(statement: VersionStatement(workspaceId: node.workspaceId, nodeId: node.id, versionId: version.id,
                                                            objectId: version.objectId, contentSuite: version.contentSuite)),
            keyEpoch: node.keyEpoch, envelope: (try? base64urlDecode(value: version.contentKeyEnvelope)) ?? Data(),
            signer: version.signer?.id, signature: signature(version.signature), rekey: rekey(version.rekey)
        )
    }

    static func versionRecord(_ version: VersionListView, of node: NodeView) -> ServedRecord {
        ServedRecord(
            statement: .version(statement: VersionStatement(workspaceId: node.workspaceId, nodeId: node.id, versionId: version.id,
                                                            objectId: version.objectId, contentSuite: version.contentSuite)),
            keyEpoch: node.keyEpoch, envelope: (try? base64urlDecode(value: version.contentKeyEnvelope)) ?? Data(),
            signer: version.signer?.id, signature: signature(version.signature), rekey: rekey(version.rekey)
        )
    }

    // MARK: Shapes

    func view(_ groupId: String, chain: AcceptedRosters, areas: [FamilyArea], reset: Bool) -> FamilyView {
        let roster = chain.roster()
        var owners: [String?: Int] = [:]
        for listing in ledger.foreignListings() where listing.groupId.lowercased() == groupId.lowercased() {
            owners[listing.openedBy, default: 0] += 1
        }
        return FamilyView(
            groupId: groupId, rosterVersion: roster.rosterVersion, rosterDigest: chain.rosterDigest(), groupKeyVersion: chain.groupKeyVersion(),
            members: roster.members.filter { $0.status == .active }.map {
                FamilyMember(userId: $0.userId, roles: $0.roles.map(Self.role), commitment: Self.commitment(of: $0), since: $0.sinceVersion)
            },
            areas: areas, recordReset: reset, ownEntryWrong: !chain.ownEntryWrongAt().isEmpty, ownEntryBehind: !chain.ownEntryBehindAt().isEmpty,
            foreign: owners.map { ForeignNotice(owner: $0.key, count: $0.value) }.sorted { ($0.owner ?? "") < ($1.owner ?? "") },
            sharing: chain.policies().sharing, unknownPolicies: chain.policies().unknownPolicies, mayShare: chain.mayShare(userId: userId.lowercased()),
            standIn: chain.policies().standIn
        )
    }

    /* The key commitment of an entry's four keys (the web's entryCommitment): nil for digests that don't decode. */
    static func commitment(of entry: RosterMember) -> String? {
        guard let mlDsa = try? digestHex(base64url: entry.mlDsaPublicKeyDigest), let kem = try? digestHex(base64url: entry.kemPublicKeyDigest) else { return nil }
        return keyCommitment(pin: PinKeys(keyVersion: entry.keyVersion, encryptionPublicKey: entry.encryptionPublicKey, signingPublicKey: entry.signingPublicKey,
                                          mlDsaPublicKeyHash: mlDsa, kemPublicKeyHash: kem, fingerprint: ""))
    }

    /* The web's names for roles (rolesLine reads `billing` and `members`). */
    static func role(_ role: GroupRole) -> String {
        switch role {
        case .billing: "billing"
        case .dataAdmin: "data-admin"
        case .guardian: "guardian"
        case .members: "members"
        case .recovery: "recovery"
        }
    }

    static func fork(of: ForkOf, version: UInt64, sides: [MarkSide]) -> FamilyFork {
        FamilyFork(memberList: of == .roster, version: version, sides: sides.map { side in
            FamilyFork.Side(digest: side.digest, from: side.from.map { source in
                switch source {
                case .pin: "your account’s earlier check"
                case .pair: "the family check you made"
                case .cache: "this device’s earlier check"
                case .join: "the join code you compared"
                case .served: "what the server shows now"
                }
            })
        })
    }

    /*
     * The core lets go of a family (docs/optional-verification.md 2.8), store before delete: it
     * drops nothing while the guard this phone holds does not cover the highest chain the session
     * accepted, and hands that guard back instead; it is stored here (merged, never lower, under the
     * guard's lock) and the core asked again with what is stored then. Nothing of the family is
     * deleted unless this says the core forgot it. A guard that can't be stored throws (the wipe
     * waits, and the family says it couldn't save on this phone); one that couldn't be read over a
     * floor throws too. A held guard that disagrees with the core's floor (GUARD_CONFLICT) or is past
     * it (GUARD_AHEAD) is the core's refusal, thrown: nothing of the family goes. False when an
     * acceptance landed in between every time: the wipe waits for the next answer.
     */
    func forgetInCore(_ groupId: String) async throws -> Bool {
        let at = Self.checkTime(now())
        for _ in 0 ..< 4 {
            let answer = try ledger.forgetGroup(groupId: groupId, guard: try await vault.heldFamilyGuard(groupId), checkedAt: at)
            guard let pin = answer.guard else {
                // Let go of in the core: nothing is written under its chains any more, so no guard it left is owed.
                await vault.familyGuardsForgotten(groupId)
                return true
            }
            if answer.unreadable { throw GuardError.unreadable }
            guard let history = answer.history else { throw GuardError.unsaved }
            try await vault.keepFamilyGuard(groupId, pin, of: history)
        }
        familyLog.notice("A family wipe waits: an acceptance landed while it ran.")
        return false
    }

    /* A check time as pins carry it: ISO 8601 UTC to the millisecond, as the web's toISOString. */
    static func checkTime(_ date: Date) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        formatter.timeZone = TimeZone(identifier: "UTC")
        return formatter.string(from: date)
    }
}
