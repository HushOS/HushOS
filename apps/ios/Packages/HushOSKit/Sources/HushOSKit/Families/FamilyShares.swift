import Foundation
import HushOSCore

/*
 * Sharing from family folders (docs/family-sharing-design.md), the phone's half of the web's
 * client.ts share/createLink over the worker's driveSealShare, driveSealLink, familySharesCheck and
 * familySharesSign:
 *
 * - A share or link made in a family folder carries a record its maker signs (the core's
 *   `family_share_record`, refused unless the family's setting allows this person), sent beside
 *   the envelope; the server refuses one without it.
 * - Its digest then joins the folder's `family-shares` list (a workspace document sealed under the
 *   folder's area key by the ledger): read, checked against the family's member list, the next
 *   version signed with the digest added, sealed and written over the version read. Another
 *   device's write in between (`stale`) is read again and the change made again over it, which is
 *   the three-way merge. Ending one takes its digest out the same way, best effort.
 * - Each check moves this device's mark of the folder's list (kept per workspace in
 *   `local/groups`), which refuses a replayed older list and guards a key change.
 */

/* The core's and the server's words (SHARING_NOT_ALLOWED, 409 `family-sharing`). */
let familySharingRefused = "Your family’s managers haven’t turned on sharing for you."

public enum FamilySharingWords {
    /* The workspace document kind of a family folder's list of shares. */
    static let documentKind = "family-shares"
    /* The share sheet's one line in a family folder. */
    public static let familySees = "Your family can see what you share."
    /* The family's setting, on its page. */
    public static let whoCan = "Who can share outside the family"
    public static let unknownPolicies = "Update HushOS to change these settings."
    /* Who opens a link, in the words of the Shared page's own list (Trust/Outgoing.swift). */
    public static func link(password: Bool) -> String { password ? "Anyone with the link and its password" : "Anyone with the link" }
    public static let narrowTitle = "Change who can share?"
    public static let narrowBody = "Shares and links this setting no longer allows end now."
    public static let endTitle = "End this share?"
    public static let endBody = "They can’t open it any more. Copies they saved stay with them."
    /* A share made whose digest couldn't be added to the folder's list: the share stands, and the next key change may end it. */
    public static let unlisted = "Shared, but it may end by itself later. Share it again to fix that."
    /* A share ended whose digest couldn't be taken off the folder's list yet: kept on this phone and tried again. */
    public static let endUnlisted = "Ended, but your family’s list still shows it. HushOS tries again by itself."
    /* The server's 409 `member` and `shared-by-other`. */
    public static let member = "They’re in your family, so they can already open this."
    public static let tooManyShares = "It’s shared with as many people as it can be. Stop sharing with someone first."
    public static let tooManyLinks = "This has as many links as it can have. Turn one off first."
    public static let sharedByOther = "Someone in your family already shared this with them. Only they or a family manager can change it."

    /* What a key change's walk did with a folder's shares, for the manager running it. */
    public static func carried(_ report: FamilyCarryTotals) -> [String] {
        var lines = ["\(report.carried) \(report.carried == 1 ? "share" : "shares") kept."]
        if report.fromRemoved > 0 {
            lines.append(report.fromRemoved == 1 ? "1 was made by someone no longer in the family. Check it in Shared outside the family."
                : "\(report.fromRemoved) were made by people no longer in the family. Check them in Shared outside the family.")
        }
        if report.ended > 0 { lines.append("\(report.ended) \(report.ended == 1 ? "share" : "shares") ended.") }
        // Android's CarryTally: the folder's list didn't read or didn't match, so nothing on it could be carried.
        if report.listUnreadable { lines.append(listUnreadable) }
        return lines
    }

    /* A walk ended a folder's shares because its list couldn't be checked (unreadable, or not this folder's): Android's words. */
    public static let listUnreadable = "This folder’s sharing couldn’t be checked, so some shares ended."

    /*
     * A key change whose items with a share or link wait for the folder's list of shares to be written again (the web's
     * RotationWaitsError): everything else got its new keys. `listWaits` elsewhere than a manager's device that tried;
     * `listWaitsHere` on one whose repairs kept losing to someone else's write.
     */
    public static let listWaits = "A manager’s device needs to update this folder’s sharing first. Until then it can’t be shared, or a share ended, from here."
    public static let listWaitsHere = "HushOS tries again by itself."

    /*
     * What a manager is told when their device wrote a folder's list of shares again and left shares off it that are still
     * live, which their item's next key change ends (the web's endingWords): nothing when none were. By item name where the
     * device has every one, up to three; else "Some shares".
     */
    public static func ending(folder: String?, names: [String?]) -> String? {
        guard !names.isEmpty else { return nil }
        let place = folder.map { " in “\($0)”" } ?? ""
        let again = "If someone loses access, share with them again."
        var known: [String] = []
        for case let name? in names where !known.contains(name) { known.append(name) }
        if known.isEmpty || names.contains(where: { $0 == nil }) || known.count > 3 { return "Some shares\(place) will end. \(again)" }
        let listed = known.count == 1 ? "“\(known[0])”" : known.dropLast().map { "“\($0)”" }.joined(separator: ", ") + " and “\(known.last!)”"
        return "Some shares of \(listed)\(place) will end. \(again)"
    }

    /* The setting's name for each value. */
    public static func label(_ policy: SharingPolicy) -> String {
        switch policy {
        case .off: "No one"
        case .managers: "Managers"
        case .everyone: "Everyone"
        }
    }
}

/* What a walk carried, ended and carried from people since removed, over every folder it walked. */
public struct FamilyCarryTotals: Sendable, Equatable {
    public var carried = 0
    public var ended = 0
    public var fromRemoved = 0
    /* A share or link ended because the folder's list didn't read or didn't match (CarryReason.listUnreadable, .listMismatch). */
    public var listUnreadable = false
    /* The item itself was set aside: nothing opens it, and it has no new keys. */
    var aside = false
    public init(carried: Int = 0, ended: Int = 0, fromRemoved: Int = 0, listUnreadable: Bool = false) {
        (self.carried, self.ended, self.fromRemoved, self.listUnreadable) = (carried, ended, fromRemoved, listUnreadable)
    }
    public var isEmpty: Bool { carried == 0 && ended == 0 && fromRemoved == 0 }
    /* A node the server took: what its carry kept and ended. */
    mutating func add(_ node: CarriedNode) {
        // A link the core couldn't seal again (its secret no longer opens) ends with the old key: counted as ended, not kept.
        let unsealable = Set(node.node.unsealableLinks.map { $0.lowercased() })
        let endedIds = Set(node.ended.map { $0.id.lowercased() })
        carried += node.carried.filter { !unsealable.contains($0.lowercased()) }.count
        ended += node.ended.count + unsealable.subtracting(endedIds).count
        fromRemoved += Int(node.fromRemoved)
        if node.ended.contains(where: { $0.reason == .listUnreadable || $0.reason == .listMismatch }) { listUnreadable = true }
    }
}

extension SharingPolicy {
    /* Whether going from `self` to `next` lets fewer people share: it ends what the new setting no longer allows. */
    public func narrows(to next: SharingPolicy) -> Bool {
        func width(_ policy: SharingPolicy) -> Int {
            switch policy {
            case .off: 0
            case .managers: 1
            case .everyone: 2
            }
        }
        return width(next) < width(self)
    }
}

/*
 * The folder's list as read: the version to write over (0: none yet), the document opened, nil when there is none, and
 * the number it opened under (what its envelope is sealed to, so the server can't give it another), nil with none.
 */
struct FamilySharesRead: Sendable, Equatable {
    let version: Int
    let json: String?
    var number: UInt64? = nil
}

/*
 * The core's refusals of a list against this device's mark (family_shares.rs): an older copy (OLDER_LIST), and a list
 * someone with the folder's key wrote out of turn (REPAIRABLE_LISTS: UNLINKED_LIST, GAP_WRITER_LEFT), which a
 * manager's device writes again (`repairList`).
 */
enum FamilyListRefusal {
    static let older = "The server sent an older list of this folder’s shares than this device has seen."
    static let repairable: Set<String> = [
        "The server sent a list of this folder’s shares that does not follow the one this device saw.",
        "This folder’s list of shares was last written by someone no longer in the family, after versions this device never saw.",
    ]

    static func isRepairable(_ error: Error) -> Bool { (error as? CoreError).map { repairable.contains(FamilyWords.message(of: $0)) } ?? false }
    static func isOlder(_ error: Error) -> Bool { (error as? CoreError).map { FamilyWords.message(of: $0) == older } ?? false }
}

/*
 * Shares a manager's device left off a folder's list as it wrote it again, still live: their item's next key change ends
 * them. Kept for the app to tell that manager once (Vault.sharesEnding, FamilySharingWords.ending), `notice` posted as
 * some are added. `nodeIds`: one per share or link, in the order the server listed them.
 */
public struct FamilySharesEnding: Sendable, Equatable {
    public static let notice = Notification.Name("HushOSFamilySharesEnding")
    public let workspaceId: String
    public let nodeIds: [String]
}

/* A share a repair left off the list, still live, by its record's digest (nil: none that reads). */
struct FamilyLeftOff: Sendable, Equatable {
    let nodeId: String
    let digest: String?
}

extension DocumentView {
    /* The version as the core and the next write take it; one no server counts to (below zero, at the end of Int) is refused, never converted. */
    var listVersion: UInt64 {
        get throws {
            guard version >= 0, version < Int.max, let version = UInt64(exactly: version) else { throw FamilyFailure(message: FamilyWords.couldntCheckKeys) }
            return version
        }
    }
}

/* Another device wrote the list since it was read: read again and redo. */
struct FamilySharesStale: Error {}

/* A share or link made but not added to the folder's list. `trustChanged` as on the share it stands for (SharedWith). */
public struct FamilySharesUnlisted: WordedError, GrantMade {
    public var trustChanged = false
    public var errorDescription: String? { FamilySharingWords.unlisted }
}

/* One grant on a folder's list: an item and who it is shared with (a user id, or `link:<id>`). A pair has one live entry. */
public struct FamilyGrant: Codable, Sendable, Hashable {
    public let nodeId: String
    public let grantee: String
    public init(nodeId: String, grantee: String) {
        self.nodeId = nodeId.lowercased()
        self.grantee = grantee.lowercased()
    }
    init(_ entry: FamilyListEntry) { self.init(nodeId: entry.nodeId, grantee: entry.grantee) }
}

/*
 * What one update of a folder's list of shares goes through. The vault is the live one (the
 * server's document route, the ledger's seal and checks); tests hand in their own.
 */
protocol FamilySharesLedger: Sendable {
    func readList(_ workspaceId: String) async throws -> FamilySharesRead
    /* The entries a list holds, checked against the family's member list (the device's mark moved on). */
    func checkList(_ workspaceId: String, read: FamilySharesRead) async throws -> [FamilyListEntry]
    /* The next version's document, signed, with `entries` as the live grants, and the mark to keep once it is written. */
    func signList(_ workspaceId: String, current: FamilySharesRead, entries: [FamilyListEntry]) async throws -> FamilySharesSigned
    /*
     * A list `checkList` refused as written out of turn (FamilyListRefusal.isRepairable), written again by a manager's
     * device. Once that is stored, the shares still live that it left off; none where another device's write came first:
     * read again. Nil where this device can't. A key change this device hasn't taken is thrown.
     */
    func repairList(_ workspaceId: String, read: FamilySharesRead) async throws -> [FamilyLeftOff]?
    /* Keeps what repairs left off for the manager to be told (FamilySharesEnding). */
    func tellEnding(_ workspaceId: String, _ leftOff: [FamilyLeftOff]) async
    /* Sealed and written over `base`; FamilySharesStale when another write landed first. */
    func writeList(_ workspaceId: String, base: Int, json: String) async throws
    /* The mark a written version moved this device's mark to: kept only after its write landed. */
    func keepMark(_ workspaceId: String, _ mark: FamilySharesMark) async throws
    /* Grants ended here whose removal from the list couldn't be written yet: taken off with the next write, until one lands. */
    func pendingRemovals(_ workspaceId: String) async -> [FamilyGrant]
    /* Those no longer on the list after a write that landed, or none there to begin with, or shared again. */
    func settleRemovals(_ workspaceId: String, _ grants: [FamilyGrant]) async
    /* A key change met (the folder's key moved under the list): the family checked again before the one retry. */
    func keyChanged(_ workspaceId: String) async
}

enum FamilySharesList {
    /* Writes tried before giving up: each try reads the list again. */
    static let tries = 4

    /*
     * The folder's list with `change` made to its entries, over whatever version is current when it
     * is written: read, checked, changed, signed, written; a write another device beat is read again
     * and the change made again over theirs. Nothing is written when the change changes nothing.
     * Owed removals ride along: every entry of an owed grant is left out, and the grant settled once
     * a version without it landed (or the list held none of it). Whether a version was written.
     */
    @discardableResult
    static func update(_ workspaceId: String, on ledger: some FamilySharesLedger, change: @Sendable ([FamilyListEntry]) -> [FamilyListEntry]) async throws -> Bool {
        // What a repair on the way left off, told once the edit is through: a share this edit lists is live and not on the
        // list yet, and doesn't end.
        var leftOff: [FamilyLeftOff] = []
        do {
            let done = try await update(workspaceId, on: ledger, leftOff: &leftOff, change: change)
            await ledger.tellEnding(workspaceId, leftOff.filter { !($0.digest.map(done.listed.contains) ?? false) })
            return done.wrote
        } catch {
            await ledger.tellEnding(workspaceId, leftOff)
            throw error
        }
    }

    /* An edit through: whether a version was written, and the digests the list holds. */
    private typealias Edited = (wrote: Bool, listed: Set<String>)

    private static func update(_ workspaceId: String, on ledger: some FamilySharesLedger, leftOff: inout [FamilyLeftOff],
                               change: @Sendable ([FamilyListEntry]) -> [FamilyListEntry]) async throws -> Edited {
        do {
            return try await attempt(workspaceId, on: ledger, leftOff: &leftOff, change: change)
        } catch where Vault.keyChangeMet(error) {
            // The folder's key changed under the list (the server's 409 `key-changed`, or the ledger's own words): the
            // family checked again, then tried once more, as the tag list is. A second refusal is said.
            await ledger.keyChanged(workspaceId)
            return try await attempt(workspaceId, on: ledger, leftOff: &leftOff, change: change)
        }
    }

    private static func attempt(_ workspaceId: String, on ledger: some FamilySharesLedger, leftOff: inout [FamilyLeftOff],
                                change: @Sendable ([FamilyListEntry]) -> [FamilyListEntry]) async throws -> Edited {
        for _ in 0 ..< tries {
            let (read, entries) = try await checked(workspaceId, on: ledger, leftOff: &leftOff) { try await ledger.checkList(workspaceId, read: $0) }
            let owed = Set(await ledger.pendingRemovals(workspaceId))
            let next = change(entries).filter { !owed.contains(FamilyGrant($0)) }
            if next == entries {
                // Nothing to write: an owed grant the list doesn't hold is done.
                await ledger.settleRemovals(workspaceId, Array(owed))
                return (false, Set(entries.map(\.digest)))
            }
            let signed = try await ledger.signList(workspaceId, current: read, entries: next)
            do {
                try await ledger.writeList(workspaceId, base: read.version, json: signed.document)
            } catch is FamilySharesStale {
                continue
            }
            // Only once the write landed: a refused write moves no mark, and settles no removal.
            try await ledger.keepMark(workspaceId, signed.mark)
            await ledger.settleRemovals(workspaceId, Array(owed))
            return (true, Set(next.map(\.digest)))
        }
        throw FamilySharesStale()
    }

    /* Repairs of one list before this device goes on without it (the web's LIST_TRIES). */
    static let repairs = 3

    /*
     * The folder's list read and `check`ed. One refused as written out of turn is written again where this person manages
     * the family (`repairList`) and read again, at most `repairs` times; any other refusal, or one this device can't
     * repair, is thrown. What the repairs left off is told at once.
     */
    static func checked<T>(_ workspaceId: String, on ledger: some FamilySharesLedger, isolation: isolated (any Actor)? = #isolation,
                           _ check: (FamilySharesRead) async throws -> T) async throws -> (read: FamilySharesRead, value: T) {
        var leftOff: [FamilyLeftOff] = []
        do {
            let done = try await checked(workspaceId, on: ledger, leftOff: &leftOff, isolation: isolation, check)
            await ledger.tellEnding(workspaceId, leftOff)
            return done
        } catch {
            await ledger.tellEnding(workspaceId, leftOff)
            throw error
        }
    }

    /* The same with what the repairs left off added to `leftOff`, for a caller about to write the list. */
    private static func checked<T>(_ workspaceId: String, on ledger: some FamilySharesLedger, leftOff: inout [FamilyLeftOff],
                                   isolation: isolated (any Actor)? = #isolation,
                                   _ check: (FamilySharesRead) async throws -> T) async throws -> (read: FamilySharesRead, value: T) {
        var repaired = 0
        while true {
            let read = try await ledger.readList(workspaceId)
            do {
                return (read, try await check(read))
            } catch let refused where FamilyListRefusal.isRepairable(refused) && repaired < repairs {
                guard let left = try await ledger.repairList(workspaceId, read: read) else { throw refused }
                leftOff += left
                repaired += 1
            }
        }
    }

    /* A grant made: its pair's entries (a role change's earlier one included) replaced by this one, in one edit. */
    static func granting(_ entry: FamilyListEntry) -> @Sendable ([FamilyListEntry]) -> [FamilyListEntry] {
        { entries in entries.filter { FamilyGrant($0) != FamilyGrant(entry) } + [entry] }
    }

    /* A grant ended: every entry of its pair leaves, whatever record the server serves for it. */
    static func ending(_ grant: FamilyGrant) -> @Sendable ([FamilyListEntry]) -> [FamilyListEntry] {
        { entries in entries.filter { FamilyGrant($0) != grant } }
    }
}

/*
 * This device's marks of each family folder's list (the core's FamilySharesMark): the newest list
 * version seen at each member list version, so an older list the server replays is refused. One
 * file per account in `local/groups`, out of backups and wiped with the account.
 */
struct FamilySharesMarks: Sendable {
    let folder: URL
    let userId: String
    /* The session writes are kept to: none once it ended, so nothing comes back after a sign-out. Nil: unbound (tests). */
    var session: CopySession? = nil

    static func shared(for userId: String) -> FamilySharesMarks {
        FamilySharesMarks(folder: Unbacked.local.appendingPathComponent("groups", isDirectory: true), userId: userId)
    }

    /* The core's SeenList, `records` included: what lets a later check judge a removed person's shares. */
    private struct Seen: Codable, Equatable {
        let rosterVersion: UInt64
        let listVersion: UInt64
        let digest: String
        var records: [String]? = nil
        init(_ seen: SeenList) { (rosterVersion, listVersion, digest, records) = (seen.rosterVersion, seen.listVersion, seen.digest, seen.records) }
        var seen: SeenList { SeenList(rosterVersion: rosterVersion, listVersion: listVersion, digest: digest, records: records) }
    }

    /* A mark kept beside a roster call until it lands (KeptCall). */
    struct Stored: Codable, Equatable {
        private let seen: [Seen]
        private let documentVersion: UInt64?
        init(_ mark: FamilySharesMark) { (seen, documentVersion) = (mark.seen.map(Seen.init), mark.documentVersion) }
        var mark: FamilySharesMark { FamilySharesMark(seen: seen.map(\.seen), documentVersion: documentVersion) }
    }

    private var file: URL? {
        guard FamilyRecords.valid(userId.lowercased()) else { return nil }
        return folder.appendingPathComponent("\(userId.lowercased()).family-shares.json")
    }

    /*
     * The mark's document number (FamilySharesMark.documentVersion) by folder, in a file of its own: a build from before it
     * writes the marks file back as it reads it, and with the number gone this device could no longer tell a list written
     * out of turn from an older copy. Only ever raised. What such a build still costs: its rows may be from a list taken at
     * a later number than this says, so a later list may read as out of turn where it is older, and a manager's device
     * writes it again (never taken as it is).
     */
    private var numberFile: URL? {
        guard FamilyRecords.valid(userId.lowercased()) else { return nil }
        return folder.appendingPathComponent("\(userId.lowercased()).family-shares-number.json")
    }

    /*
     * One that is there and doesn't read is no number, as on Android and for a mark kept before it was: the rows still
     * refuse an older list, and the next list read keeps its number again. Never a refusal of the mark, which would stop
     * every edit and key change of the folder for good.
     */
    private func numbers() -> [String: UInt64] {
        guard let numberFile, let data = try? Data(contentsOf: numberFile) else { return [:] }
        return (try? JSONDecoder().decode([String: UInt64].self, from: data)) ?? [:]
    }

    /* A file that is there and doesn't read throws: a mark is never taken for none. */
    func read(_ workspaceId: String) throws -> FamilySharesMark? {
        guard let file, FileManager.default.fileExists(atPath: file.path) else { return nil }
        guard let data = try? Data(contentsOf: file), let all = try? JSONDecoder().decode([String: [Seen]].self, from: data) else { throw GuardError.unreadable }
        guard let rows = all[workspaceId.lowercased()] else { return nil }
        let number = numbers()[workspaceId.lowercased()] ?? 0
        return FamilySharesMark(seen: rows.map(\.seen), documentVersion: number > 0 ? number : nil)
    }

    /*
     * Keeps `mark`. `seen`: what the list holds counts as seen, which only a family check's read does, once nobody had left
     * unmarked (FamilySync.seeShares). Anything else that read the list (an edit, a walk's batch, the empty list put back, a
     * roster call) may have done so while someone who left was still on the member list, so it only moves the version
     * (`moved`).
     */
    func write(_ workspaceId: String, _ mark: FamilySharesMark, seen: Bool = false) throws {
        guard let session else { return try store(workspaceId, mark, seen: seen) }
        guard try session.whileOpen({ try store(workspaceId, mark, seen: seen); return true }) == true else { throw GuardError.unsaved }
    }

    /* What the core keeps of a mark, and refuses one past: rows, and record digests over all of them (family_shares.rs). */
    static let rows = 64
    static let records = 4096

    /*
     * A mark moved by an edit or a walk (the web's movedMark): its rows move the newest version this device refuses to go
     * behind, and of what each holds only what was seen before, and is still listed, counts as seen (of a row held already,
     * what it held). The first list a device ever meets is kept with its own records, or the next one's would be judged as by
     * a device that has seen none, which carries whatever is listed.
     */
    static func moved(_ stored: [SeenList], _ new: [SeenList]) -> [SeenList] {
        new.map { row in
            let before = stored.filter { $0.rosterVersion <= row.rosterVersion && $0.records != nil }.max { $0.rosterVersion < $1.rosterVersion }?.records
            let listed = row.records.map(Set.init)
            var moved = row
            moved.records = before.map { seen in listed.map { listed in seen.filter(listed.contains) } ?? seen } ?? row.records
            return moved
        }
    }

    /*
     * A mark without the rows no list at the document's `number` could have (the core's rows_in_reach): what a walk's
     * starting mark becomes once the newest mark took a list there, since the repair or read that did let go of them.
     */
    static func inReach(_ mark: FamilySharesMark, at number: UInt64?) -> FamilySharesMark {
        let limits = [mark.documentVersion, number].compactMap { $0.map { $0.addingReportingOverflow(versionsAhead) } }.filter { !$0.overflow }.map(\.partialValue)
        return FamilySharesMark(seen: mark.seen.filter { row in limits.allSatisfy { row.listVersion <= $0 } }, documentVersion: mark.documentVersion)
    }

    /*
     * Two marks as one (the web's mergeMarks): each member list version's row from whichever saw the newer list there (the
     * later one's on a tie, unless only the stored one holds that row's records), the newest 64, and, newest first, the
     * record sets that fit. A mark only moves forward: a batch's answer that comes late never puts an older one back.
     */
    static func merged(_ stored: [SeenList], _ new: [SeenList]) -> [SeenList] {
        merged(FamilySharesMark(seen: stored, documentVersion: nil), FamilySharesMark(seen: new, documentVersion: nil)).seen
    }

    /* How far a list's version may be above its document's number (the core's LIST_VERSIONS_AHEAD). */
    static let versionsAhead: UInt64 = 1 << 32

    /*
     * The same with each mark's document number (the web's mergeMarks): the higher of the two goes with the rows, and a row
     * no list could have goes, or it would stay the newest for good: one above its own mark's number by more than
     * `versionsAhead`, or, for a mark kept without one, above the merged number by more.
     */
    static func merged(_ stored: FamilySharesMark, _ new: FamilySharesMark) -> FamilySharesMark {
        let number = max(stored.documentVersion ?? 0, new.documentVersion ?? 0)
        func known(_ mark: FamilySharesMark) -> [SeenList] {
            let reach = mark.documentVersion ?? number
            guard reach > 0 else { return mark.seen }
            let (limit, over) = reach.addingReportingOverflow(versionsAhead)
            return over ? mark.seen : mark.seen.filter { $0.listVersion <= limit }
        }
        var rows = Dictionary(known(stored).map { ($0.rosterVersion, $0) }, uniquingKeysWith: { $0.listVersion >= $1.listVersion ? $0 : $1 })
        for row in known(new) {
            let held = rows[row.rosterVersion]
            if held.map({ row.listVersion > $0.listVersion || (row.listVersion == $0.listVersion && row.digest == $0.digest && row.records != nil) }) ?? true {
                rows[row.rosterVersion] = row
            }
        }
        var kept = Array(rows.values.sorted { $0.rosterVersion < $1.rosterVersion }.suffix(Self.rows))
        var total = 0
        for index in kept.indices.reversed() {
            guard let records = kept[index].records else { continue }
            if total + records.count > Self.records { kept[index].records = nil } else { total += records.count }
        }
        return FamilySharesMark(seen: kept, documentVersion: number > 0 ? number : nil)
    }

    private func store(_ workspaceId: String, _ mark: FamilySharesMark, seen: Bool) throws {
        guard let file, let numberFile else { throw GuardError.unsaved }
        var all: [String: [Seen]] = [:]
        if FileManager.default.fileExists(atPath: file.path) {
            guard let data = try? Data(contentsOf: file), let read = try? JSONDecoder().decode([String: [Seen]].self, from: data) else { throw GuardError.unreadable }
            all = read
        }
        var numbers = numbers()
        // Against what is stored now, under the same lock: another write may have landed since this mark was made.
        let key = workspaceId.lowercased()
        let heldNumber = numbers[key] ?? 0
        let held = FamilySharesMark(seen: all[key]?.map(\.seen) ?? [], documentVersion: heldNumber > 0 ? heldNumber : nil)
        let new = seen ? mark : FamilySharesMark(seen: Self.moved(held.seen, mark.seen), documentVersion: mark.documentVersion)
        let merged = Self.merged(held, new)
        all[key] = merged.seen.map(Seen.init)
        _ = Unbacked.folder(folder)
        do { try JSONEncoder().encode(all).write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication]) } catch { throw GuardError.unsaved }
        // After the rows, as the web keeps them: a write cut short between leaves rows without their number, which judge as a
        // mark from before it (shared items wait), never a number ahead of the rows it came with.
        guard let number = merged.documentVersion, number > heldNumber else { return }
        numbers[key] = number
        do { try JSONEncoder().encode(numbers).write(to: numberFile, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication]) } catch { throw GuardError.unsaved }
    }
}

/*
 * Removals from a folder's list still owed: a share or link the server ended whose digest couldn't be
 * taken off the list then. Per account in `local/groups` (wiped with the account at sign-out), by
 * folder; tried again with the next write of that list and at every family check.
 */
struct FamilySharesPending: Sendable {
    let folder: URL
    let userId: String
    /* As FamilySharesMarks: written only while the session stands, one change at a time under its lock. */
    var session: CopySession? = nil

    static func shared(for userId: String) -> FamilySharesPending {
        FamilySharesPending(folder: Unbacked.local.appendingPathComponent("groups", isDirectory: true), userId: userId)
    }

    private var file: URL? {
        guard FamilyRecords.valid(userId.lowercased()) else { return nil }
        return folder.appendingPathComponent("\(userId.lowercased()).family-shares-pending.json")
    }

    func all() -> [String: [String]] {
        guard let file, let data = try? Data(contentsOf: file), let read = try? JSONDecoder().decode([String: [String]].self, from: data) else { return [:] }
        return read
    }

    /* The grants owed in a folder (the item key changes started are kept beside them, under `started:`). */
    func of(_ workspaceId: String) -> [FamilyGrant] { Self.grants(all()[workspaceId.lowercased()]) }

    /* The same for what a list is signed by (`repairList`): a file that is there and doesn't read throws, never none owed. */
    func owed(in workspaceId: String) throws -> [FamilyGrant] { Self.grants(try whole()[workspaceId.lowercased()]) }

    private static func grants(_ keys: [String]?) -> [FamilyGrant] {
        (keys ?? []).compactMap { key in
            let parts = key.split(separator: "|", maxSplits: 1).map(String.init)
            return parts.count == 2 ? FamilyGrant(nodeId: parts[0], grantee: parts[1]) : nil
        }
    }

    private static func key(_ grant: FamilyGrant) -> String { "\(grant.nodeId)|\(grant.grantee)" }

    func owe(_ grant: FamilyGrant, in workspaceId: String) throws {
        try change { held in
            if held[workspaceId.lowercased()]?.contains(Self.key(grant)) != true { held[workspaceId.lowercased(), default: []].append(Self.key(grant)) }
        }
    }

    func settle(_ grants: [FamilyGrant], in workspaceId: String) { drop(grants.map(Self.key), in: workspaceId) }

    /* Item key changes this account started (an end's), by folder, until walked to their end: its own to resume. */
    func started(in workspaceId: String) -> [String] { all()["started:" + workspaceId.lowercased()] ?? [] }
    func start(_ nodeId: String, in workspaceId: String) { try? change { $0["started:" + workspaceId.lowercased(), default: []].append(nodeId.lowercased()) } }
    func finish(_ nodeId: String, in workspaceId: String) { drop([nodeId.lowercased()], in: "started:" + workspaceId) }

    func drop(_ digests: [String], in workspaceId: String) {
        guard !digests.isEmpty else { return }
        try? change { held in
            held[workspaceId.lowercased()] = held[workspaceId.lowercased()]?.filter { !digests.contains($0) }
            if held[workspaceId.lowercased()]?.isEmpty == true { held[workspaceId.lowercased()] = nil }
        }
    }

    /* What repairs left off, still live, by folder, until the manager is told (FamilySharesEnding), under `ending:`. */
    private static let endingKey = "ending:"
    var ending: [FamilySharesEnding] {
        all().filter { $0.key.hasPrefix(Self.endingKey) }.sorted { $0.key < $1.key }
            .map { FamilySharesEnding(workspaceId: String($0.key.dropFirst(Self.endingKey.count)), nodeIds: $0.value) }
    }
    func tell(_ nodeIds: [String], in workspaceId: String) { try? change { $0[Self.endingKey + workspaceId.lowercased(), default: []] += nodeIds } }
    /* Takes what is about to be told off; false when something else took it, or it couldn't be: told once. */
    func told(_ shares: FamilySharesEnding) -> Bool {
        var took = false
        let key = Self.endingKey + shares.workspaceId.lowercased()
        do {
            try change { held in
                guard let ending = held[key], ending.starts(with: shares.nodeIds) else { return }
                let rest = Array(ending.dropFirst(shares.nodeIds.count))
                held[key] = rest.isEmpty ? nil : rest
                took = true
            }
        } catch { return false }
        return took
    }

    /* What is kept: none where there is no file, and one that is there and doesn't read throws. */
    private func whole() throws -> [String: [String]] {
        guard let file, FileManager.default.fileExists(atPath: file.path) else { return [:] }
        guard let data = try? Data(contentsOf: file), let read = try? JSONDecoder().decode([String: [String]].self, from: data) else { throw GuardError.unreadable }
        return read
    }

    private func change(_ edit: (inout [String: [String]]) -> Void) throws {
        guard let session else { return try store(edit) }
        guard try session.whileOpen({ try store(edit); return true }) == true else { throw GuardError.unsaved }
    }

    private func store(_ edit: (inout [String: [String]]) -> Void) throws {
        guard let file else { throw GuardError.unsaved }
        // One that is there and doesn't read is never written over as none: what it owes would be lost.
        var held = try whole()
        edit(&held)
        _ = Unbacked.folder(folder)
        do { try JSONEncoder().encode(held).write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication]) } catch { throw GuardError.unsaved }
    }
}

/* A share's grantee on the list is its user id; a link's, `link:<id>`. */
enum FamilyGrantee {
    static func of(_ row: FamilyShareRow) -> String? {
        row.isLink ? try? linkGrantee(linkId: row.id) : row.grantee?.id
    }
}

/* A share or link the server ended whose digest is still on its folder's list: kept and tried again. */
public struct FamilyEndUnlisted: WholeSentence {
    public var errorDescription: String? { FamilySharingWords.endUnlisted }
}

/* A family's share or link as GET /groups/:id/shares lists it for its managers. */
public struct FamilyShareRow: Codable, Sendable, Identifiable, Hashable {
    public struct Person: Codable, Sendable, Hashable {
        public let id: String
        public let name: String
        public let email: String
        /* As a sentence says them; nil when nothing of them can be shown. */
        public var shown: String? { lineName(name, email: email) }
    }
    public let id: String
    public let workspaceId: String
    public let nodeId: String
    /* Nil for a link. */
    public var role: String? = nil
    public let createdAt: String
    public let sharedBy: Person?
    /* Nil for a link (or someone whose account is gone). */
    public var grantee: Person? = nil
    /* Links only. */
    public var expiresAt: String? = nil
    public var hasPassword: Bool? = nil
    /* Its record's digest as the server says it: shown only, never what an end takes off the list (FamilyShareDigest). */
    public var recordDigest: String? = nil
    /* Its record as served: what an end derives the digest it takes off the list from. */
    public var record: SharedWithMeView.Record? = nil
    public var isLink: Bool { role == nil }
}

/*
 * The managers' list as a repair goes by it (`repairList`), whole or not at all: an answer without one of its lists, or
 * with a row that names no folder, item or record (null where it has none), is no answer. Read as less than it said, live
 * shares would leave the folder's list.
 */
struct FamilyLiveShare: Decodable, Sendable {
    let workspaceId: String
    let nodeId: String
    /* A user id, or `link:<id>`; empty for someone the server doesn't name. */
    var grantee = ""
    let digest: String?

    private enum CodingKeys: CodingKey { case id, workspaceId, nodeId, grantee, record }
    init(from decoder: any Decoder) throws {
        let row = try decoder.container(keyedBy: CodingKeys.self)
        (workspaceId, nodeId) = (try row.decode(String.self, forKey: .workspaceId), try row.decode(String.self, forKey: .nodeId))
        id = try row.decode(String.self, forKey: .id)
        let record = try row.decodeNil(forKey: .record) ? nil : row.decode(SharedWithMeView.Record.self, forKey: .record)
        digest = record.flatMap { try? shareRecordDigest(record: $0.signed) }
        grantee = try row.decodeIfPresent(FamilyShareRow.Person.self, forKey: .grantee)?.id ?? ""
    }
    fileprivate let id: String
    var grant: FamilyGrant { FamilyGrant(nodeId: nodeId, grantee: grantee) }
}

struct FamilyLiveShares: Decodable, Sendable {
    let rows: [FamilyLiveShare]
    private enum CodingKeys: CodingKey { case shares, links }
    init(from decoder: any Decoder) throws {
        let lists = try decoder.container(keyedBy: CodingKeys.self)
        rows = try lists.decode([FamilyLiveShare].self, forKey: .shares) + lists.decode([FamilyLiveShare].self, forKey: .links).map { link in
            var link = link
            link.grantee = try linkGrantee(linkId: link.id)
            return link
        }
    }
}

public struct FamilySharesListing: Codable, Sendable, Equatable {
    public let shares: [FamilyShareRow]
    public let links: [FamilyShareRow]
    /* Shares first, then links, each newest first. */
    public var rows: [FamilyShareRow] {
        shares.sorted { $0.createdAt > $1.createdAt } + links.sorted { $0.createdAt > $1.createdAt }
    }
}

extension Vault {
    /* This account's marks and owed removals, written only while this vault's session stands. */
    nonisolated var sharesMarks: FamilySharesMarks {
        var marks = FamilySharesMarks.shared(for: session.userId)
        marks.session = copySession
        return marks
    }
    nonisolated var sharesPending: FamilySharesPending {
        var pending = FamilySharesPending.shared(for: session.userId)
        pending.session = copySession
        return pending
    }

    /* Shares this device's repairs left off a folder's list, for its manager to be told, each once (`toldSharesEnding`). */
    public nonisolated var sharesEnding: [FamilySharesEnding] { sharesPending.ending }
    /* Called as they are told: false when they were already, or the session ended, and nothing is to be said. */
    public nonisolated func toldSharesEnding(_ shares: FamilySharesEnding) -> Bool { sharesPending.told(shares) }
}

extension Vault: FamilySharesLedger {
    func readList(_ workspaceId: String) async throws -> FamilySharesRead {
        guard let document = try await api.document(workspaceId: workspaceId, kind: FamilySharingWords.documentKind) else {
            return FamilySharesRead(version: 0, json: nil)
        }
        if let suite = document.envelopeSuite, suite != NodeView.readableEnvelopeSuite { throw DriveAPIError.newerEnvelope }
        let number = try document.listVersion
        let json = try areaLedger.openDocument(workspaceId: workspaceId, kind: FamilySharingWords.documentKind, version: number,
                                               envelope: try base64urlDecode(value: document.envelope))
        return FamilySharesRead(version: document.version, json: json, number: number)
    }

    /*
     * This device's mark having seen the folder's list whole, as read (written again first where this person manages the
     * family and it was written out of turn) and checked against the family's member list; kept nowhere yet (`keepSeen`),
     * with the number of the document it was read at. The core hands back a row as it is when an edit moved it to this very
     * version already, with only what was seen before, so what the list holds is put in here. Nil when there is no list.
     */
    func checkedMark(_ workspaceId: String) async throws -> FamilySharesMark? {
        let (_, checked) = try await FamilySharesList.checked(workspaceId, on: self) { read -> FamilySharesChecked? in
            // No list, as in a folder that never shared: nothing seen, whatever the mark, and no member list asked for.
            guard read.json != nil else { return nil }
            return try areaLedger.familySharesCheck(workspaceId: workspaceId, document: read.json, documentVersion: read.number,
                                                    rosters: try await servedRosters(of: workspaceId), mark: try sharesMarks.read(workspaceId))
        }
        guard let checked else { return nil }
        var mark = checked.mark
        if let list = checked.list, let last = mark.seen.indices.last, mark.seen[last].listVersion == list.listVersion {
            mark.seen[last].records = list.entries.map(\.digest).sorted()
        }
        return mark
    }

    /* A mark of lists read whole, kept as that (FamilySync.seeShares). */
    func keepSeen(_ workspaceId: String, _ mark: FamilySharesMark) throws { try sharesMarks.write(workspaceId, mark, seen: true) }

    func checkList(_ workspaceId: String, read: FamilySharesRead) async throws -> [FamilyListEntry] {
        let marks = sharesMarks
        let checked = try areaLedger.familySharesCheck(workspaceId: workspaceId, document: read.json, documentVersion: read.number,
                                                       rosters: try await servedRosters(of: workspaceId), mark: try marks.read(workspaceId))
        try marks.write(workspaceId, checked.mark)
        return checked.list?.entries ?? []
    }

    func signList(_ workspaceId: String, current: FamilySharesRead, entries: [FamilyListEntry]) async throws -> FamilySharesSigned {
        try areaLedger.familySharesSign(workspaceId: workspaceId, current: current.json, documentVersion: current.number,
                                        rosters: try await servedRosters(of: workspaceId), entries: entries,
                                        writer: try await listedKeys(workspaceId), mark: try sharesMarks.read(workspaceId))
    }

    /*
     * The next version of a list someone wrote out of turn, by a manager's device (the web's repairList): the entries on it
     * that this device also saw before and that the managers' list (GET /groups/:id/shares) still serves as live, less what
     * this device ended itself and still owes the list (the core's family_shares_repair). Sealed at the number after the one
     * it was read at and put over it; the mark kept once it is stored. Shares still live that it left off are answered:
     * their item's next key change ends them. None where another write came first; nil where this device can't: someone who
     * doesn't manage the family (the server refuses them its list), a mark that holds nothing to go by, one or removals
     * owed that don't read, a request that failed. A key change this device hasn't taken is thrown, for the family to be checked again.
     */
    func repairList(_ workspaceId: String, read: FamilySharesRead) async throws -> [FamilyLeftOff]? {
        guard let json = read.json, let number = read.number, let groupId = familyAreaGroup[workspaceId.lowercased()] else { return nil }
        do {
            // After the list: a share made since is live and not on it, never the other way round.
            let live = try await GroupsAPI(drive: api).familyLiveShares(groupId).filter { $0.workspaceId.lowercased() == workspaceId.lowercased() }
            let owed = try sharesPending.owed(in: workspaceId)
            guard let repaired = try areaLedger.familySharesRepair(
                workspaceId: workspaceId, current: json, documentVersion: number, rosters: try await servedRosters(of: workspaceId),
                mark: try sharesMarks.read(workspaceId), live: live.compactMap(\.digest),
                ended: owed.map { FamilyListEntry(digest: "", nodeId: $0.nodeId, grantee: $0.grantee) }, writer: try await listedKeys(workspaceId))
            else { return nil }
            do {
                try await writeList(workspaceId, base: read.version, json: repaired.document)
            } catch is FamilySharesStale {
                return []
            }
            try sharesMarks.write(workspaceId, repaired.mark)
            let kept = Set(repaired.kept)
            return live.filter { at in !(at.digest.map(kept.contains) ?? false) && !owed.contains(at.grant) }
                .map { FamilyLeftOff(nodeId: $0.grant.nodeId, digest: $0.digest) }
        } catch {
            if endsSession(error) || Self.keyChangeMet(error) { throw error }
            return nil
        }
    }

    func tellEnding(_ workspaceId: String, _ leftOff: [FamilyLeftOff]) async {
        guard !leftOff.isEmpty else { return }
        sharesPending.tell(leftOff.map(\.nodeId), in: workspaceId)
        NotificationCenter.default.post(name: FamilySharesEnding.notice, object: nil, userInfo: ["userId": session.userId])
    }

    /*
     * The folder's list read, checked and, where this person manages the family, written again, with this device's mark
     * moved to it: before a roster call seals it again with the folder's new key, so the call vouches for the top folder's
     * shares by it. What fails is left to the call, which ends what it can't vouch for, never refused for it.
     */
    func settleList(_ workspaceId: String) async {
        _ = try? await FamilySharesList.checked(workspaceId, on: self) { try await checkList(workspaceId, read: $0) }
    }

    /* Moves this device's mark, nothing of the list counting as seen for it (FamilySharesMarks.write). */
    func keepMark(_ workspaceId: String, _ mark: FamilySharesMark) async throws {
        try sharesMarks.write(workspaceId, mark)
    }

    func pendingRemovals(_ workspaceId: String) async -> [FamilyGrant] { sharesPending.of(workspaceId) }

    func settleRemovals(_ workspaceId: String, _ grants: [FamilyGrant]) async { sharesPending.settle(grants, in: workspaceId) }

    func keyChanged(_ workspaceId: String) async { await familyJudge?.recheck(workspaceId) }

    func writeList(_ workspaceId: String, base: Int, json: String) async throws {
        try await writing {
            guard try await familyTarget(workspaceId) else { throw FamilyWriteError.notOpen }
            let sealed = try areaLedger.sealDocument(workspaceId: workspaceId, kind: FamilySharingWords.documentKind, version: UInt64(base + 1), json: json)
            try await sendingIntoFamily(workspaceId)
            do {
                // The key version it is sealed under: the server takes it only at the folder's current one (409 `key-changed`).
                _ = try await api.putDocument(workspaceId: workspaceId, kind: FamilySharingWords.documentKind, version: base,
                                              envelope: base64urlEncode(bytes: sealed.envelope), keyVersion: sealed.keyVersion)
            } catch DriveAPIError.stale {
                throw FamilySharesStale()
            } catch DriveAPIError.server(409, _) {
                throw FamilySharesStale()
            }
        }
    }

    /*
     * The family's member lists as served (route 5, base64url statements): what a list's writer and
     * its records name. The core keeps only those on the chain it committed, so the server can add none.
     */
    func servedRosters(of workspaceId: String) async throws -> [String] {
        guard let groupId = familyAreaGroup[workspaceId.lowercased()] else { throw FamilyWriteError.notOpen }
        let groups = GroupsAPI(drive: api)
        var statements: [String] = []
        var cursor = 0
        for _ in 0 ..< 64 {
            let page = try await groups.rosters(groupId, after: cursor)
            statements += page.rosters.map(\.statement)
            guard let next = page.next else { return statements }
            guard next > cursor else { break }
            cursor = next
        }
        throw FamilyFailure(message: "This family’s member list is too long to load.")
    }

    /*
     * A grant made (a share, a link, a role change's new record) put on the folder's list: its pair's entry replaced
     * by this one in one edit. A list that can't be written leaves it made but unlisted: a partial success, said so
     * (FamilySharesUnlisted). Shared again, a removal still owed for the pair goes.
     */
    func listFamilyShare(_ record: SignedShareRecord, in workspaceId: String, nodeId: String, grantee: String) async throws {
        let grant = FamilyGrant(nodeId: nodeId, grantee: grantee)
        do {
            let entry = FamilyListEntry(digest: try shareRecordDigest(record: record), nodeId: grant.nodeId, grantee: grant.grantee)
            sharesPending.settle([grant], in: workspaceId)
            try await FamilySharesList.update(workspaceId, on: self, change: FamilySharesList.granting(entry))
        } catch {
            // Whatever stopped it, a session that ended included: the grant is made, and a caller told otherwise would delete
            // what was just shared. The next request says the session ended.
            throw FamilySharesUnlisted()
        }
    }

    /*
     * A share or link that ended off its folder's list: every entry of its (item, grantee) pair leaves, whatever record
     * the server serves for it, so a stale statement can't keep the grant listed. Done when none is left in the version
     * written, or the list held none (nothing written, nothing owed). Only a write that genuinely failed leaves the
     * removal owed (per account, folder and pair), taken off with the next write or family check until one lands; the
     * end is then said not done. Whether it is off now.
     */
    func unlistFamilyShare(_ grant: FamilyGrant, in workspaceId: String) async throws -> Bool {
        // Kept before the list is asked, so an app stopped in between still takes it off later; settled by the write that
        // leaves it out, or by a list that holds none.
        try? sharesPending.owe(grant, in: workspaceId)
        do {
            try await FamilySharesList.update(workspaceId, on: self, change: FamilySharesList.ending(grant))
            return true
        } catch {
            if endsSession(error) { throw error }
            return false
        }
    }

    /* Removals still owed in the family's writable folders, tried again (at each family check). Whether any is still owed. */
    public func retryPendingRemovals(_ view: FamilyView) async throws -> Bool {
        let pending = sharesPending
        var owed = false
        for area in view.areas where area.openable && area.write == .writable && !pending.of(area.workspaceId).isEmpty {
            do {
                try await FamilySharesList.update(area.workspaceId, on: self, change: { $0 })
            } catch {
                if endsSession(error) { throw error }
            }
            owed = owed || !pending.of(area.workspaceId).isEmpty
        }
        return owed
    }

    /* The record a share or link in a family folder carries, as the server takes it. */
    static func wire(_ record: SignedShareRecord) -> [String: Any] {
        ["statement": record.statement, "signature": record.signature, "granterMlDsaPublicKey": record.granterMlDsaPublicKey]
    }
}

/*
 * Who outside the family can open a family item, one folder of its path at a time (docs/family-sharing-design.md 5):
 * people ("Sam, through “Trips”"), and whether a link does, said once for the whole path and without a folder, as the
 * web and Android say it. A link that has expired opens nothing.
 */
public enum FamilyOutside {
    public static let anyoneWithTheLink = "Anyone with the link"

    /* One folder's people not named nearer, each saying which folder it comes through when that isn't the item itself. */
    static func people(_ shares: [ShareView], through folder: String?, seen: inout Set<String>) -> [FamilyWhoCanOpen.Reach.Person] {
        var out: [FamilyWhoCanOpen.Reach.Person] = []
        for share in shares where seen.insert(share.grantee.id.lowercased()).inserted {
            out.append(.init(name: share.grantee.name.isEmpty ? share.grantee.email : share.grantee.name, through: folder))
        }
        return out
    }

    /* Whether a link that hasn't ended is among them. */
    static func opens(_ links: [LinkView], now: Date) -> Bool {
        links.contains { link in link.expiresAt.flatMap(parseDate).map { $0 > now } ?? true }
    }
}

/*
 * Who can open a family item, as Info and the viewer say it (the web's FamilyAccess): the family, then everyone
 * outside it the item's own grants and every folder's above it reach (FamilyOutside), walked up to the folder's top.
 * Never the family alone when that may not be all: a grant query that fails, a folder above that can't be found, a
 * path that loops back on itself or runs past 64 folders, each make the answer incomplete instead.
 */
public enum FamilyWhoCanOpen {
    public static let incomplete = "Couldn’t load everyone who can open this."
    /* The most steps up from an item, the server's deepest (an item at depth 64). */
    public static let depth = 64

    public enum Answer: Sendable, Equatable {
        case lines([String])
        case incomplete
    }

    /*
     * Who an item reaches through its grants and those of the folders above it, as far as they could be read. `complete`
     * only when every one was: what Info says needs it, and what "Replace and delete the original?" says names whoever was
     * found anyway. `family`: the family whose folder it is in; nil in My files.
     */
    public struct Reach: Sendable, Equatable {
        public struct Person: Sendable, Equatable {
            public let name: String
            /* The folder above that lets them in; nil on the item itself. */
            public let through: String?
        }
        public let family: String?
        public var people: [Person] = []
        public var linked = false
        /* A link on the path, past its end date or not: whoever had it could have opened the item. */
        public var hadLink = false
        public var complete = false

        public init(family: String?) { self.family = family }

        public var everyone: String? { family.map { "Everyone in \($0)" } }
        public var answer: Answer {
            guard complete else { return .incomplete }
            return .lines([everyone].compactMap { $0 } + people.map { $0.name + ($0.through.map { ", through “\($0)”" } ?? "") } + (linked ? [FamilyOutside.anyoneWithTheLink] : []))
        }
    }

    public static func collect(_ item: Opened, family: String, now: Date = Date(),
                               shares: @Sendable (Opened) async throws -> [ShareView],
                               links: @Sendable (Opened) async throws -> [LinkView],
                               parent: @Sendable (String) async -> Opened?) async -> Answer {
        await reach(item, family: family, now: now, shares: shares, links: links, parent: parent).answer
    }

    /*
     * `shares` and `links`: an item's or folder's, each thrown when it can't be asked. One that fails takes nothing from
     * what the other found, and the folders above are still asked. `parent`: a folder by id in the item's workspace, nil
     * when it can't be found. The top folder's parent is the workspace (or none).
     */
    public static func reach(_ item: Opened, family: String?, now: Date = Date(),
                             shares: @Sendable (Opened) async throws -> [ShareView],
                             links: @Sendable (Opened) async throws -> [LinkView],
                             parent: @Sendable (String) async -> Opened?) async -> Reach {
        let workspace = item.node.workspaceId.lowercased()
        var reach = Reach(family: family)
        var seen: Set<String> = []
        var visited: Set<String> = []
        var failed = false
        var current = item
        // The item itself, then at most `depth` steps up: the top folder is at depth 0, so an item at 64 has 65 on its path.
        for _ in 0 ... depth {
            guard visited.insert(current.id.lowercased()).inserted else { return reach }
            if let found = try? await shares(current) {
                reach.people += FamilyOutside.people(found, through: current.id == item.id ? nil : current.name, seen: &seen)
            } else {
                failed = true
            }
            if let found = try? await links(current) {
                reach.linked = reach.linked || FamilyOutside.opens(found, now: now)
                reach.hadLink = reach.hadLink || !found.isEmpty
            } else {
                failed = true
            }
            guard let up = current.node.parentId?.lowercased(), up != workspace else {
                reach.complete = !failed
                return reach
            }
            guard let next = await parent(up), next.node.workspaceId.lowercased() == workspace else { return reach }
            current = next
        }
        return reach
    }
}

extension Vault {
    /* A folder of a family workspace by id: held already, or listed (which opens it through the ledger); nil when it can't be. */
    public func familyFolder(_ id: String, in workspaceId: String) async -> Opened? {
        let ref = NodeRef(workspaceId: workspaceId, nodeId: id)
        if let held = item(ref) { return held }
        _ = try? await listChildren(of: id, in: workspaceId)
        return item(ref)
    }

    /*
     * Who a family item reaches outside the family, from the grants the server serves for it and every folder above it:
     * whoever in the family made them, never this account's own sharing. `known`: a folder the caller holds already.
     */
    public func familyReach(_ item: Opened, family: String, known: @Sendable (String) async -> Opened?) async -> FamilyWhoCanOpen.Reach {
        let workspace = item.node.workspaceId
        return await FamilyWhoCanOpen.reach(item, family: family,
                                            shares: { try await self.shares(of: $0) }, links: { try await self.links(for: $0) },
                                            parent: { id in
                                                if let held = await known(id) { return held }
                                                return await self.familyFolder(id, in: workspace)
                                            })
    }

    /*
     * Who could already have `item`, as "Replace and delete the original?" says it: the folders above it and every grant on
     * the way as the server serves them now, never as a list read earlier had them. `item`: its own row as just listed.
     */
    public func reachNow(_ item: Opened, family: String?) async -> FamilyWhoCanOpen.Reach {
        var above: [String: Opened] = [:]
        if let parent = item.node.parentId, let listing = try? await listChildren(of: parent, in: item.node.workspaceId) {
            for node in [listing.folder] + listing.ancestors { above[node.id.lowercased()] = try? open(node, replacing: true) }
        }
        let path = above
        return await FamilyWhoCanOpen.reach(item, family: family, shares: { try await self.shares(of: $0) }, links: { try await self.links(for: $0) },
                                            parent: { path[$0.lowercased()] })
    }
}

/*
 * A family folder's grants as any member reads them (GET /workspaces/:id/grants): each share's item and who it is
 * with, each link's item and end date. What a family folder's list says of who can open an item, as My files' list
 * says it of one's own: the item's own grants only (a folder above is the folder's to say).
 */
public struct WorkspaceGrants: Codable, Sendable, Equatable {
    public struct Share: Codable, Sendable, Equatable {
        public struct Grantee: Codable, Sendable, Equatable {
            public let id: String
            public let name: String
        }
        public let nodeId: String
        public let grantee: Grantee
    }
    public struct Link: Codable, Sendable, Equatable {
        public let nodeId: String
        public let expiresAt: String?
    }
    public let shares: [Share]
    public let links: [Link]

    /* An item's own grants: the names it is shared with, each once, and whether a link that hasn't ended opens it. */
    public func of(_ nodeId: String, now: Date = Date()) -> (names: [String], link: Bool) {
        var seen: Set<String> = []
        let names = shares.filter { $0.nodeId.lowercased() == nodeId.lowercased() && seen.insert($0.grantee.id.lowercased()).inserted }.map(\.grantee.name)
        let link = links.contains { $0.nodeId.lowercased() == nodeId.lowercased() && ($0.expiresAt.flatMap(parseDate).map { $0 > now } ?? true) }
        return (names, link)
    }
}

extension WorkspaceGrants {
    /*
     * A family item's line in a list, as My files' rows say an own item's (DriveStore.accessLine): "Anyone with the
     * link" while a link that hasn't ended opens it, else the first names it is shared with ("Sam", "Sam and Priya");
     * nil when it has none of its own.
     */
    public func line(for nodeId: String, now: Date = Date()) -> (text: String, link: String?)? {
        let (names, link) = of(nodeId, now: now)
        if link { return ("", FamilyOutside.anyoneWithTheLink) }
        let firsts = names.map { $0.split(separator: " ").first.map(String.init) ?? $0 }
        switch firsts.count {
        case 0: return nil
        case 1: return (firsts[0], nil)
        default: return (firsts.dropLast().joined(separator: ", ") + " and " + firsts.last!, nil)
        }
    }
}

extension DriveAPI {
    public func workspaceGrants(_ workspaceId: String) async throws -> WorkspaceGrants {
        try await performPublic(try requestPublic("/workspaces/\(workspaceId)/grants"), as: WorkspaceGrants.self)
    }
}
