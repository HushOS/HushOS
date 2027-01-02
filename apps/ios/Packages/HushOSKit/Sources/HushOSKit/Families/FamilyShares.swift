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
 * the number it opened under (what its envelope is sealed to, so the server can't give it another), nil with none. `owed`: the
 * ends this device owed the list as the read began, all that may be judged by it: one owed since may follow a later list.
 */
struct FamilySharesRead: Sendable, Equatable {
    let version: Int
    let json: String?
    var number: UInt64? = nil
    var owed: [FamilyEnd] = []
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
 * What this device owes a folder's list, an end or what a share made here replaced (the core's FamilyEnd,
 * docs/family-sharing-design.md, "What an end takes off"). Kept as `node|grantee`, as an earlier release kept every one, and
 * `node|grantee|version|digest|except` where it names more.
 */
extension FamilyEnd {
    init(_ grant: FamilyGrant, digest: String? = nil, addedAt: UInt64? = nil, except: String? = nil) {
        self.init(nodeId: grant.nodeId, grantee: grant.grantee, digest: digest, addedAt: addedAt, except: except)
    }
    var grant: FamilyGrant { FamilyGrant(nodeId: nodeId, grantee: grantee) }

    var kept: String {
        let pair = "\(nodeId)|\(grantee)"
        guard digest != nil || addedAt != nil || except != nil else { return pair }
        return "\(pair)|\(addedAt.map(String.init) ?? "")|\(digest ?? "")|\(except ?? "")"
    }
    /* Nil for one that doesn't read: taken for one that names less, it would take more off. */
    init?(kept: String) {
        let parts = kept.split(separator: "|", omittingEmptySubsequences: false).map(String.init)
        guard parts.count == 2 || parts.count == 5, !parts[0].isEmpty, !parts[1].isEmpty else { return nil }
        let grant = FamilyGrant(nodeId: parts[0], grantee: parts[1])
        guard parts.count == 5 else { self.init(grant); return }
        let version = UInt64(parts[2])
        guard parts[2].isEmpty || (version ?? 0) > 0 else { return nil }
        self.init(grant, digest: parts[3].isEmpty ? nil : parts[3], addedAt: version, except: parts[4].isEmpty ? nil : parts[4])
    }
}

/*
 * A look owed at what a folder's list holds for a pair, once this device ended or shared it: what the server, asked after the
 * list was read, doesn't serve as live comes off too (`FamilySharesList.compared`). It takes nothing off itself. `except`: the
 * record shared here. Each has a `name` of its own, so an earlier edit's answer never settles a later one. `from`: the version
 * of the document a share's list was sent as; only a list read or stored at that version or later pays it. `sent`: when the
 * share or end it is for went out. It is kept as that goes, so that an app stopped meanwhile still owes it, and let go of only
 * when the server refuses. While the request may be under way it waits: the server's word would be from before it landed.
 */
struct FamilyLook: Sendable, Hashable {
    let grant: FamilyGrant
    var except: String? = nil
    var name = UUID().uuidString.lowercased()
    var from: Int? = nil
    var sent: Int? = nil

    /* No client waits this long for an answer. A clock that was set since counts as over. */
    static let requestSeconds = 120
    func going() -> FamilyLook { FamilyLook(grant: grant, except: except, name: name, from: from, sent: Int(Date().timeIntervalSince1970)) }
    func underWay(at now: Date = Date()) -> Bool { sent.map { abs(Int(now.timeIntervalSince1970) - $0) < Self.requestSeconds } ?? false }

    var kept: String {
        "\(grant.nodeId)|\(grant.grantee)|\(except ?? "")|\(name)" + (sent.map { "|\(from.map(String.init) ?? "")|\($0)" } ?? from.map { "|\($0)" } ?? "")
    }
}

extension FamilyLook {
    init?(kept: String) {
        let parts = kept.split(separator: "|", omittingEmptySubsequences: false).map(String.init)
        guard (4 ... 6).contains(parts.count), !parts[0].isEmpty, !parts[1].isEmpty, !parts[3].isEmpty else { return nil }
        let (from, sent) = (parts.count > 4 ? Int(parts[4]) : nil, parts.count == 6 ? Int(parts[5]) : nil)
        guard parts.count == 4 || (from ?? 0) > 0 || (parts.count == 6 && parts[4].isEmpty), parts.count < 6 || sent != nil else { return nil }
        self.init(grant: FamilyGrant(nodeId: parts[0], grantee: parts[1]), except: parts[2].isEmpty ? nil : parts[2], name: parts[3], from: from, sent: sent)
    }
}

/* All this device owes a folder's list. */
struct FamilyOwed: Sendable, Equatable {
    var ends: [FamilyEnd] = []
    var looks: [FamilyLook] = []
    var isEmpty: Bool { ends.isEmpty && looks.isEmpty }
    /* Whether trying again soon may settle something. A look that waits, for a later list or its request, is asked again at each family check. */
    var isDue: Bool { !ends.isEmpty || looks.contains { $0.from == nil && !$0.underWay() } }

    /* Each once: an end by all it says, a look by its name, as it is owed for the latest list. */
    mutating func merge() {
        var (seen, named) = (Set<FamilyEnd>(), Set<String>())
        ends = ends.filter { seen.insert($0).inserted }
        let latest = Dictionary(looks.map { ($0.name, $0) }) { ($1.from ?? 0) > ($0.from ?? 0) ? $1 : $0 }
        looks = looks.compactMap { named.insert($0.name).inserted ? latest[$0.name] : nil }
    }
}

/* What was owed before a change and is after it, and whether that is kept: the same as before where it couldn't be. */
typealias FamilyPended = (before: FamilyOwed, after: FamilyOwed, stored: Bool)

/*
 * One change to a folder's list (the web's ListChange): what goes on, and what comes off beside what is owed: `ends` only where
 * they couldn't be kept (`FamilySharesList.owing`), for what is kept has the say. `looks`: those this edit pays. `closed`: what
 * the first list read for it closed each open end at, by which its later tries go too.
 */
struct FamilyListChange: Sendable {
    var add: FamilyListEntry? = nil
    var ends: [FamilyEnd] = []
    var looks: [FamilyLook] = []
    fileprivate var closed: [FamilyEnd: FamilyEnd] = [:]
}

/* A share or link the server made, on its way to its folder's list. Only `Vault.grantInFamily` makes one: what it takes off is owed by then. */
struct FamilyToList: Sendable {
    let workspaceId: String
    fileprivate let change: FamilyListChange
}

/* What a folder's list holds as this device read or stored it, and the version of its document (0 with none). */
struct FamilyListNow: Sendable {
    let number: Int
    let entries: [FamilyListEntry]
}

/* A folder's list as checked: its version (0 with none) and its entries. */
struct FamilyListChecked: Sendable, Equatable {
    var version: UInt64 = 0
    var entries: [FamilyListEntry] = []
}

/*
 * What one update of a folder's list of shares goes through. The vault is the live one (the
 * server's document route, the ledger's seal and checks); tests hand in their own.
 */
protocol FamilySharesLedger: Sendable {
    func readList(_ workspaceId: String) async throws -> FamilySharesRead
    /* What a list holds, checked against the family's member list (the device's mark moved on). */
    func openList(_ workspaceId: String, read: FamilySharesRead) async throws -> FamilyListChecked
    /* The next version's document, signed, with `entries` as the live grants, and the mark to keep once it is written. */
    func signList(_ workspaceId: String, current: FamilySharesRead, entries: [FamilyListEntry]) async throws -> FamilySharesSigned
    /*
     * A list `openList` refused as written out of turn (FamilyListRefusal.isRepairable), written again by a manager's
     * device, less what `read` was owed and still is. Once that is stored, the shares still live that it left off; none where
     * another device's write came first: read again. Nil where this device can't. A key change this device hasn't taken is thrown.
     */
    func repairList(_ workspaceId: String, read: FamilySharesRead) async throws -> [FamilyLeftOff]?
    /* Keeps what repairs left off for the manager to be told (FamilySharesEnding). */
    func tellEnding(_ workspaceId: String, _ leftOff: [FamilyLeftOff]) async
    /* Sealed and written over `base`; FamilySharesStale when another write landed first. */
    func writeList(_ workspaceId: String, base: Int, json: String) async throws
    /* The mark a written version moved this device's mark to: kept only after its write landed. */
    func keepMark(_ workspaceId: String, _ mark: FamilySharesMark) async throws
    /* What this device owes the list: taken off with the next write, until one lands. */
    func owed(_ workspaceId: String) async -> FamilyOwed
    /* Changes what is owed, in one step, each thing kept once (`FamilyOwed.merge`). One that can't be kept changes nothing. */
    @discardableResult
    func pend(_ workspaceId: String, _ change: @Sendable (inout FamilyOwed) -> Void) async -> FamilyPended
    /* One read, change and write of the list at a time on this device: two would only beat each other's writes. */
    func inTurn<T: Sendable>(_ workspaceId: String, _ body: @Sendable () async throws -> T) async throws -> T
    /* The records among `entries`, all of one item, that the server serves as live; nil for an answer that isn't whole. */
    func served(_ entries: [FamilyListEntry], in workspaceId: String) async -> Set<String>?
    /* A key change met (the folder's key moved under the list): the family checked again before the one retry. */
    func keyChanged(_ workspaceId: String) async
}

enum FamilySharesList {
    /* Writes tried before giving up: each try reads the list again. */
    static let tries = 4

    /* Edits one share or end makes before the rest of its look is left to the family's next check. */
    static let looks = 3
    /* The most entries a list holds (the core's MAX_FAMILY_SHARES). */
    static let most = 4096

    /*
     * A share or link just made, and the edit that puts it on the folder's list in place of every entry the list held for its
     * pair. What it replaces is owed from here on: what was listed up to `before`, the newest version this phone had seen as it
     * was sent, and a look at the rest, for one listed later may be a newer share. Nothing owed for the pair takes the record
     * itself off.
     */
    static func made(_ add: FamilyListEntry, before: UInt64, in workspaceId: String, on ledger: some FamilySharesLedger,
                     than: [FamilyLook] = []) async -> FamilyListChange {
        let grant = FamilyGrant(add)
        var change = await owing(FamilyOwed(ends: before > 0 ? [FamilyEnd(grant, addedAt: before, except: add.digest)] : [],
                                            looks: [FamilyLook(grant: grant, except: add.digest)]), in: workspaceId, on: ledger, than: than, excepting: add)
        change.add = add
        return change
    }

    /* What is owed from here on, in place of the looks `than` and with `made`'s record excepted, and the edit that takes it off. */
    static func owing(_ more: FamilyOwed, in workspaceId: String, on ledger: some FamilySharesLedger, than: [FamilyLook] = [],
                      excepting made: FamilyListEntry? = nil) async -> FamilyListChange {
        let pair = made.map { FamilyGrant($0) }
        let kept = await ledger.pend(workspaceId) { owed in
            let ends: [FamilyEnd] = owed.ends.compactMap { at in
                guard let made, at.grant == pair else { return at }
                return at.digest == made.digest ? nil : FamilyEnd(at.grant, digest: at.digest, addedAt: at.addedAt, except: made.digest)
            }
            owed.ends = ends + more.ends
            // One owed for a later list than was looked at stays.
            owed.looks = owed.looks.filter { at in !than.contains { $0.name == at.name && ($0.from ?? 0) >= (at.from ?? 0) } } + more.looks
        }.after.ends
        return FamilyListChange(ends: more.ends.filter { !kept.contains($0) }, looks: more.looks)
    }

    /*
     * The folder's list with `change` made to its entries, and its looks paid by the list as this device then read or stored it:
     * what they find comes off in another edit, at most `looks` times over. A share is listed once written, whatever is still
     * owed; an end isn't finished while its look found more, or got no whole answer.
     */
    static func update(_ workspaceId: String, on ledger: some FamilySharesLedger, change: FamilyListChange) async throws {
        var change = change
        let sharing = change.add != nil
        for time in 0 ... looks {
            let listed: FamilyListNow
            do {
                listed = try await edited(workspaceId, on: ledger, change: &change)
            } catch {
                if time > 0, sharing { return }
                throw error
            }
            let paid = change.looks
            let before = await ledger.owed(workspaceId)
            let (found, unpaid) = await compared(paid, with: listed, in: workspaceId, on: ledger)
            let again = await sharedSince(before, in: workspaceId, on: ledger)
            let gone = found.filter { !again.contains(Shared($0.grant, $0.digest)) }
            change = await owing(FamilyOwed(ends: gone, looks: unpaid), in: workspaceId, on: ledger, than: paid)
            if unpaid.isEmpty { return }
            // No answer, or listed again behind every edit: the family's next check goes on from here.
            if gone.isEmpty || time == looks {
                if !sharing { throw FamilySharesStale() }
                return
            }
        }
    }

    private struct Shared: Hashable {
        let grant: FamilyGrant
        let digest: String?
        init(_ grant: FamilyGrant, _ digest: String?) { (self.grant, self.digest) = (grant, digest) }
    }

    /* What was shared here again since `before` was owed: what is owed for that share excepts it. One owed longer says nothing of it. */
    private static func sharedSince(_ before: FamilyOwed, in workspaceId: String, on ledger: some FamilySharesLedger) async -> Set<Shared> {
        let (now, looks) = (await ledger.owed(workspaceId), Set(before.looks.map(\.name)))
        return Set(now.ends.filter { !before.ends.contains($0) }.map { Shared($0.grant, $0.except) }
            + now.looks.filter { !looks.contains($0.name) }.map { Shared($0.grant, $0.except) })
    }

    /*
     * What `looks` find: of what `listed`, read or stored by this device just now, holds for their pairs, what the server, asked
     * after that, doesn't serve as live. A share is listed after the server made it, and off the list after the server ended it,
     * so the two can cross: whoever comes last finds the entry. It is owed up to the version it is listed at: one listed since
     * stays. `unpaid`: the looks that found something, those the server gave no whole answer to, and those owed for a later list
     * than this (`from`). Its word only ever takes more off: what this device ended itself comes off without it.
     */
    private static func compared(_ looks: [FamilyLook], with listed: FamilyListNow, in workspaceId: String,
                                 on ledger: some FamilySharesLedger) async -> (found: [FamilyEnd], unpaid: [FamilyLook]) {
        var (found, unpaid): ([FamilyEnd], [FamilyLook]) = ([], [])
        for (_, owed) in Dictionary(grouping: looks, by: \.grant.nodeId) {
            let grants = Set(owed.map(\.grant))
            let left = listed.entries.filter { grants.contains(FamilyGrant($0)) }
            let live = left.isEmpty ? [] : await ledger.served(left, in: workspaceId)
            let off = live.map { live in left.filter { !live.contains($0.digest) } } ?? []
            unpaid += owed.filter { live == nil || !off.isEmpty || ($0.from ?? 0) > listed.number }
            found += off.map { FamilyEnd(FamilyGrant($0), digest: $0.digest, addedAt: $0.addedAt) }
        }
        return (found, unpaid)
    }

    /*
     * One edit, over whatever version is current when it is written, and what the list holds then: read, checked, changed,
     * signed, written; a write another device beat is read again and the change made again over theirs. Nothing is written when
     * the change changes nothing. What is owed is taken before the list is read (after a repair on the way), and of it only what
     * still stands after is applied: what came to be owed meanwhile may follow a later list. Read, each end is closed at that
     * version, kept so before anything is written, and dropped if it takes nothing off. So neither a failed write, nor one whose
     * answer was lost, nor one another device beat, takes off what is listed later. Looks are settled by none of it.
     */
    private static func edited(_ workspaceId: String, on ledger: some FamilySharesLedger, change: inout FamilyListChange) async throws -> FamilyListNow {
        // What a repair on the way left off, told once the edit is through: a share this edit lists is live and not on the
        // list yet, and doesn't end.
        var leftOff: [FamilyLeftOff] = []
        do {
            let now = try await changing(workspaceId, on: ledger, leftOff: &leftOff, change: &change)
            let listed = Set(now.entries.map(\.digest))
            await ledger.tellEnding(workspaceId, leftOff.filter { !($0.digest.map(listed.contains) ?? false) })
            return now
        } catch {
            await ledger.tellEnding(workspaceId, leftOff)
            throw error
        }
    }

    private static func changing(_ workspaceId: String, on ledger: some FamilySharesLedger, leftOff: inout [FamilyLeftOff],
                                 change: inout FamilyListChange) async throws -> FamilyListNow {
        do {
            return try await attemptInTurn(workspaceId, on: ledger, leftOff: &leftOff, change: &change)
        } catch where Vault.keyChangeMet(error) {
            // The folder's key changed under the list (the server's 409 `key-changed`, or the ledger's own words): the
            // family checked again, then tried once more, as the tag list is. A second refusal is said.
            await ledger.keyChanged(workspaceId)
            return try await attemptInTurn(workspaceId, on: ledger, leftOff: &leftOff, change: &change)
        }
    }

    private static func attemptInTurn(_ workspaceId: String, on ledger: some FamilySharesLedger, leftOff: inout [FamilyLeftOff],
                                      change: inout FamilyListChange) async throws -> FamilyListNow {
        let asked = change
        // What it left off and closed is handed on whatever became of it.
        let (made, more, now) = try await ledger.inTurn(workspaceId) { () async -> (Result<FamilyListNow, any Error>, [FamilyLeftOff], FamilyListChange) in
            var (more, now) = ([FamilyLeftOff](), asked)
            do {
                let listed = try await attempt(workspaceId, on: ledger, leftOff: &more, change: &now)
                return (.success(listed), more, now)
            } catch {
                return (.failure(error), more, now)
            }
        }
        leftOff += more
        change = now
        return try made.get()
    }

    private static func attempt(_ workspaceId: String, on ledger: some FamilySharesLedger, leftOff: inout [FamilyLeftOff],
                                change: inout FamilyListChange) async throws -> FamilyListNow {
        for _ in 0 ..< tries {
            let (read, list) = try await checked(workspaceId, on: ledger, leftOff: &leftOff) { try await ledger.openList(workspaceId, read: $0) }
            for open in read.owed + change.ends where open.addedAt == nil && change.closed[open] == nil {
                change.closed[open] = FamilyEnd(open.grant, digest: open.digest, addedAt: list.version, except: open.except)
            }
            let (closed, listed, was) = (change.closed, Dictionary(grouping: list.entries, by: FamilyGrant.init), Set(read.owed))
            let closing: @Sendable (FamilyEnd) -> FamilyEnd? = { end in
                let end = closed[end] ?? end
                return listed[end.grant]?.contains { endsFamilyEntry(end: end, entry: $0) } == true ? end : nil
            }
            change.ends = change.ends.compactMap(closing)
            let kept = await ledger.pend(workspaceId) { now in
                now.ends = now.ends.compactMap { was.contains($0) ? closing($0) : $0 }
            }
            let standing = kept.before.ends.filter(was.contains)
            // Kept open still, one would take off what is listed after this write: nothing is sent, and it stays owed.
            if !kept.stored, standing.contains(where: { $0.addedAt == nil }) { throw GuardError.unsaved }
            let ends = standing.compactMap(closing) + change.ends
            // As they are kept now, those this write settles: where nothing could be kept, that is an end as it was.
            let given = Set(kept.after.ends).intersection(standing + ends)
            let off = taken(by: ends, from: list.entries)
            var next = list.entries.filter { $0.digest != change.add?.digest && !off.contains($0.digest) }
            if let add = change.add {
                let grant = FamilyGrant(add)
                let same = next.filter { FamilyGrant($0) == grant }
                // No room for what it replaces beside it: looked at before, not after.
                let before = await ledger.owed(workspaceId)
                if next.count >= most, !same.isEmpty, let live = await ledger.served(same, in: workspaceId) {
                    let again = await sharedSince(before, in: workspaceId, on: ledger)
                    next.removeAll { same.contains($0) && !live.contains($0.digest) && !again.contains(Shared(grant, $0.digest)) }
                }
                // Listed now, at the version written, also where the list holds the very same record.
                next.append(FamilyListEntry(digest: add.digest, nodeId: add.nodeId, grantee: add.grantee))
            } else if off.isEmpty {
                return FamilyListNow(number: read.version, entries: next)
            }
            let signed = try await ledger.signList(workspaceId, current: read, entries: next)
            if change.add != nil {
                // From here on its look is owed for the list sent now.
                let was = change.looks
                let looks = was.map { FamilyLook(grant: $0.grant, except: $0.except, name: $0.name, from: read.version + 1) }
                await ledger.pend(workspaceId) { now in now.looks += looks }
                change.looks = looks
            }
            do {
                try await ledger.writeList(workspaceId, base: read.version, json: signed.document)
            } catch is FamilySharesStale {
                continue
            }
            // Only once the write landed: a refused write moves no mark, and settles no removal.
            try await ledger.keepMark(workspaceId, signed.mark)
            await ledger.pend(workspaceId) { now in now.ends.removeAll(where: given.contains) }
            let version = signed.mark.seen.last?.listVersion ?? 0
            let entries = next.map { $0.addedAt > 0 ? $0 : FamilyListEntry(digest: $0.digest, nodeId: $0.nodeId, grantee: $0.grantee, addedAt: version) }
            return FamilyListNow(number: read.version + 1, entries: entries)
        }
        throw FamilySharesStale()
    }

    /* The records of `entries` that `ends` take off, each looked for among the ends of its own pair only. */
    static func taken(by ends: [FamilyEnd], from entries: [FamilyListEntry]) -> Set<String> {
        let owed = Dictionary(grouping: ends, by: \.grant)
        return Set(entries.filter { at in owed[FamilyGrant(at)]?.contains { endsFamilyEntry(end: $0, entry: at) } == true }.map(\.digest))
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

/* What `ask` comes to within `limit`; nil where it fails or takes longer, and it is then let go of. */
func listWithin<T: Sendable>(_ limit: Duration, _ ask: @escaping @Sendable () async throws -> T) async -> T? {
    let (answers, answer) = AsyncStream<T?>.makeStream()
    let asking = Task { answer.yield(try? await ask()) }
    let late = Task { try? await Task.sleep(for: limit); answer.yield(nil) }
    defer { asking.cancel(); late.cancel() }
    for await first in answers { return first }
    return nil
}

/*
 * What this phone still owes a folder's list (FamilyEnd): a share or link the server ended, or that a share made here
 * replaced, not taken off the list yet. Per account in `local/groups` (wiped with the account at sign-out), by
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

    /* What is owed in a folder (its looks, and the item key changes started, are kept beside the ends: `looks:`, `started:`). */
    func of(_ workspaceId: String) -> FamilyOwed { Self.owed(all(), workspaceId) }

    /* The same for what a list is signed by (`repairList`): a file that is there and doesn't read throws, never none owed. */
    func owed(in workspaceId: String) throws -> [FamilyEnd] { Self.ends(try whole()[workspaceId.lowercased()]) }

    private static func ends(_ kept: [String]?) -> [FamilyEnd] { (kept ?? []).compactMap(FamilyEnd.init(kept:)) }

    private static func owed(_ held: [String: [String]], _ workspaceId: String) -> FamilyOwed {
        FamilyOwed(ends: ends(held[workspaceId.lowercased()]), looks: (held["looks:" + workspaceId.lowercased()] ?? []).compactMap(FamilyLook.init(kept:)))
    }

    /*
     * Changes what is owed in one step, each thing kept once, whoever writes it. A file that is there and doesn't read stays
     * as it is, for the next look: none is owed by it meanwhile.
     */
    @discardableResult
    func pend(_ workspaceId: String, _ edit: (inout FamilyOwed) -> Void) -> FamilyPended {
        var (before, after) = (FamilyOwed(), FamilyOwed())
        do {
            try change { held in
                before = Self.owed(held, workspaceId)
                after = before
                edit(&after)
                after.merge()
                let (ends, looks) = (after.ends.map(\.kept), after.looks.map(\.kept))
                held[workspaceId.lowercased()] = ends.isEmpty ? nil : ends
                held["looks:" + workspaceId.lowercased()] = looks.isEmpty ? nil : looks
            }
        } catch {
            return (before, before, false)
        }
        return (before, after, true)
    }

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

    /*
     * These folders' family ended for this account: nothing is owed their lists any more, and no answer that comes late owes
     * anything again until the family is accepted here (`stands`). Their marks stay: they refuse an older list should it come
     * back. False while what was owed couldn't be let go of, also where the file can't be read now; one that is damaged owes
     * nothing.
     */
    func end(_ workspaces: [String], of groupId: String) -> Bool {
        _ = session?.whileOpen { for id in workspaces { session?.account.listsEnded[id.lowercased()] = groupId.lowercased() } }
        do { try change { _ in } } catch GuardError.unsaved { return session?.stands != true } catch { return file.flatMap { try? Data(contentsOf: $0) } != nil }
        return true
    }
    func stands(_ groupId: String) {
        _ = session?.whileOpen { session?.account.listsEnded = session?.account.listsEnded.filter { $0.value != groupId.lowercased() } ?? [:] }
    }

    /* What is kept: none where there is no file, and one that is there and doesn't read throws. */
    private func whole() throws -> [String: [String]] {
        guard let file, FileManager.default.fileExists(atPath: file.path) else { return [:] }
        guard let data = try? Data(contentsOf: file), let read = try? JSONDecoder().decode([String: [String]].self, from: data) else { throw GuardError.unreadable }
        return read
    }

    private func change(_ edit: (inout [String: [String]]) -> Void) throws {
        guard let session else { return try store(edit) }
        guard try session.whileOpen({ try store(edit, ended: session.account.listsEnded); return true }) == true else { throw GuardError.unsaved }
    }

    private func store(_ edit: (inout [String: [String]]) -> Void, ended: [String: String] = [:]) throws {
        guard let file else { throw GuardError.unsaved }
        // One that is there and doesn't read is never written over as none: what it owes would be lost.
        var held = try whole()
        let before = held
        edit(&held)
        held = held.filter { at in ended[at.key.split(separator: ":").last.map(String.init) ?? ""] == nil }
        guard held != before else { return }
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
    /* Its record's digest as the server says it: shown only, never what an end takes off the list (Vault.endsOf). */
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
        let owed = sharesPending.of(workspaceId).ends
        guard let document = try await api.document(workspaceId: workspaceId, kind: FamilySharingWords.documentKind) else {
            return FamilySharesRead(version: 0, json: nil, owed: owed)
        }
        if let suite = document.envelopeSuite, suite != NodeView.readableEnvelopeSuite { throw DriveAPIError.newerEnvelope }
        let number = try document.listVersion
        let json = try areaLedger.openDocument(workspaceId: workspaceId, kind: FamilySharingWords.documentKind, version: number,
                                               envelope: try base64urlDecode(value: document.envelope))
        return FamilySharesRead(version: document.version, json: json, number: number, owed: owed)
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

    func openList(_ workspaceId: String, read: FamilySharesRead) async throws -> FamilyListChecked {
        let marks = sharesMarks
        let checked = try areaLedger.familySharesCheck(workspaceId: workspaceId, document: read.json, documentVersion: read.number,
                                                       rosters: try await servedRosters(of: workspaceId), mark: try marks.read(workspaceId))
        try marks.write(workspaceId, checked.mark)
        return checked.list.map { FamilyListChecked(version: $0.listVersion, entries: $0.entries) } ?? FamilyListChecked()
    }
    func checkList(_ workspaceId: String, read: FamilySharesRead) async throws -> [FamilyListEntry] { try await openList(workspaceId, read: read).entries }

    func signList(_ workspaceId: String, current: FamilySharesRead, entries: [FamilyListEntry]) async throws -> FamilySharesSigned {
        try areaLedger.familySharesSign(workspaceId: workspaceId, current: current.json, documentVersion: current.number,
                                        rosters: try await servedRosters(of: workspaceId), entries: entries,
                                        writer: try await listedKeys(workspaceId), mark: try sharesMarks.read(workspaceId))
    }

    /*
     * The next version of a list someone wrote out of turn, by a manager's device (the web's repairList): the entries on it
     * that this device also saw before and that the managers' list (GET /groups/:id/shares) still serves as live, less what
     * this device ended itself before it was read and still owes the list (the core's family_shares_repair).
     * Sealed at the number after the one it was read at and put over it; the mark kept, and what it was given to take off
     * settled, once it is stored. Shares still live that it left off are answered: their item's next key change ends them. None where another write came first;
     * nil where this device can't: someone who doesn't manage the family (the server refuses them its list), a mark that
     * holds nothing to go by, one or removals owed that don't read, a request that failed. A key change this device hasn't
     * taken is thrown, for the family to be checked again.
     */
    func repairList(_ workspaceId: String, read: FamilySharesRead) async throws -> [FamilyLeftOff]? {
        guard let json = read.json, let number = read.number, let groupId = familyAreaGroup[workspaceId.lowercased()] else { return nil }
        do {
            // After the list: a share made since is live and not on it, never the other way round.
            let live = try await GroupsAPI(drive: api).familyLiveShares(groupId).filter { $0.workspaceId.lowercased() == workspaceId.lowercased() }
            // One owed since the list was read may follow a later one: it is the next edit's.
            let owed = try sharesPending.owed(in: workspaceId).filter(Set(read.owed).contains)
            guard let repaired = try areaLedger.familySharesRepair(
                workspaceId: workspaceId, current: json, documentVersion: number, rosters: try await servedRosters(of: workspaceId),
                mark: try sharesMarks.read(workspaceId), live: live.compactMap(\.digest),
                ended: owed, writer: try await listedKeys(workspaceId))
            else { return nil }
            // An open end goes by the records it takes off this list from here on, kept so before the repair is sent: whoever
            // writes the next one, and under whatever version, those come off, and a share made since stays. One that takes
            // none stays open.
            let (asked, off) = (Set(owed), Dictionary(grouping: repaired.ended, by: FamilyGrant.init))
            let byRecord: (FamilyEnd) -> [FamilyEnd] = { end in
                guard end.digest == nil, end.addedAt == nil else { return [end] }
                let on = (off[end.grant] ?? []).filter { endsFamilyEntry(end: end, entry: $0) }
                return on.isEmpty ? [end] : on.map { FamilyEnd(end.grant, digest: $0.digest, except: end.except) }
            }
            let owing = sharesPending.pend(workspaceId) { now in
                now.ends = now.ends.flatMap { asked.contains($0) ? byRecord($0) : [$0] }
            }
            // Not kept, so none is sent: the next check tries again.
            guard owing.stored else { return nil }
            let given = Set(owing.after.ends).intersection(owed + owed.flatMap(byRecord))
            do {
                try await writeList(workspaceId, base: read.version, json: repaired.document)
            } catch is FamilySharesStale {
                return []
            }
            try sharesMarks.write(workspaceId, repaired.mark)
            // None of it is on the list any more. What came to be owed or changed meanwhile stays.
            sharesPending.pend(workspaceId) { now in now.ends.removeAll(where: given.contains) }
            // Nor is anybody told of what this phone ended itself.
            let named = live.compactMap { at in at.digest.map { FamilyListEntry(digest: $0, nodeId: at.grant.nodeId, grantee: at.grant.grantee) } }
            let said = Set(repaired.kept + repaired.ended.map(\.digest)).union(FamilySharesList.taken(by: owed, from: named))
            return live.filter { at in !(at.digest.map(said.contains) ?? false) }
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

    func owed(_ workspaceId: String) async -> FamilyOwed { sharesPending.of(workspaceId) }

    @discardableResult
    func pend(_ workspaceId: String, _ change: @Sendable (inout FamilyOwed) -> Void) async -> FamilyPended {
        sharesPending.pend(workspaceId, change)
    }

    func inTurn<T: Sendable>(_ workspaceId: String, _ body: @Sendable () async throws -> T) async throws -> T {
        let turns = familyListTurns[workspaceId.lowercased()] ?? Turns(1)
        familyListTurns[workspaceId.lowercased()] = turns
        return try await turns.run(body)
    }

    /* One the server serves without its record stands for whatever is listed for its recipient. */
    func served(_ entries: [FamilyListEntry], in workspaceId: String) async -> Set<String>? {
        guard let nodeId = entries.first?.nodeId else { return [] }
        var (records, bare): (Set<String>, Set<String>) = ([], [])
        func take(_ grantee: String, _ record: SharedWithMeView.Record?) throws {
            guard !grantee.isEmpty, record?.statement.isEmpty != true else { throw FamilySharesStale() }
            if let record { records.insert(try shareRecordDigest(record: record.signed)) } else { bare.insert(grantee.lowercased()) }
        }
        let links = entries.filter { $0.grantee.hasPrefix("link:") }.count
        do {
            if links > 0 { for link in try await api.links(of: nodeId, workspaceId: workspaceId) { try take(try linkGrantee(linkId: link.id), link.record) } }
            if links < entries.count { for share in try await api.shares(of: nodeId, workspaceId: workspaceId) { try take(share.grantee.id, share.record) } }
        } catch {
            return nil
        }
        return Set(entries.filter { records.contains($0.digest) || bare.contains($0.grantee.lowercased()) }.map(\.digest))
    }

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
     * A share or link (a role change included) with this `record` made by `send`, one request (`kept`). What its folder's list
     * comes to owe goes by here alone, in one order: the newest list version this phone has seen is taken right
     * before it is sent; a look at its pair is kept as it goes out, for one that lands may stand in place of one the list holds;
     * what it replaces is kept as soon as it is made, before anything waits for the list. A refused one owes nothing. A link's
     * id is new: it replaces nothing. Then `listMade`.
     */
    func grantInFamily<Made: Sendable>(_ record: SignedShareRecord, in workspaceId: String, nodeId: String, grantee: String, kept: DriveAPI.Dispatch,
                                       _ send: () async throws -> Made) async throws -> (made: Made, toList: FamilyToList) {
        let grant = FamilyGrant(nodeId: nodeId, grantee: grantee)
        let entry = FamilyListEntry(digest: try shareRecordDigest(record: record), nodeId: grant.nodeId, grantee: grant.grantee)
        let isLink = grant.grantee.hasPrefix("link:")
        let before = isLink ? 0 : newestSeen(workspaceId).version
        let owed = FamilyOwed(looks: isLink ? [] : [FamilyLook(grant: grant)])
        owe(owed.looks, in: workspaceId, asGoes: kept)
        let made: Made
        do {
            made = try await send()
        } catch {
            await notDone(owed, in: workspaceId, kept, error, mayHaveLanded: kept.unsaid || Self.endMayHaveLanded(error))
            throw error
        }
        let change = await FamilySharesList.made(entry, before: before, in: workspaceId, on: self, than: owed.looks)
        return (made, FamilyToList(workspaceId: workspaceId, change: change))
    }

    /* These looks kept in the very step the request `kept` goes out in. One that can't be kept holds nothing up. */
    func owe(_ looks: [FamilyLook], in workspaceId: String, asGoes kept: DriveAPI.Dispatch) {
        let pending = sharesPending
        kept.whenGoing { pending.pend(workspaceId) { $0.looks += looks.map { $0.going() } } }
    }

    /*
     * A share or end that failed, once it went out: one that may have landed is owed all it would take off, its look waiting
     * from now on. A refusal lets go of the look. A session that ended meanwhile says neither, and can keep nothing any more:
     * the look kept as it went stays.
     */
    func notDone(_ owed: FamilyOwed, in workspaceId: String, _ kept: DriveAPI.Dispatch, _ error: any Error, mayHaveLanded: Bool) async {
        guard kept.went, !(error is SessionOver) else { return }
        let left = mayHaveLanded ? FamilyOwed(ends: owed.ends, looks: owed.looks.map { $0.going() }) : FamilyOwed()
        _ = await FamilySharesList.owing(left, in: workspaceId, on: self, than: owed.looks)
    }

    /*
     * A share or link just made put on its folder's list, to its end whatever becomes of the task that asks: a write stopped
     * halfway would leave what was shared off it. A list that can't be written leaves it made but unlisted: a partial success,
     * said so (FamilySharesUnlisted).
     */
    func listMade(_ made: FamilyToList) async throws {
        do {
            try await toItsEnd { try await FamilySharesList.update(made.workspaceId, on: self, change: made.change) }
        } catch {
            // Whatever stopped it, a session that ended included: the grant is made, and a caller told otherwise would delete
            // what was just shared. The next request says the session ended.
            throw FamilySharesUnlisted()
        }
    }

    /* The newest list version this phone has seen, of those a list could have, and the records on it. A mark that doesn't read counts as none. */
    private func newestSeen(_ workspaceId: String) -> (version: UInt64, records: [String]) {
        guard let mark = try? sharesMarks.read(workspaceId) else { return (0, []) }
        let rows = FamilySharesMarks.inReach(mark, at: nil).seen
        let newest = rows.map(\.listVersion).max() ?? 0
        return (newest, rows.filter { $0.listVersion == newest }.flatMap { $0.records ?? [] })
    }

    /*
     * What ending `row` takes off its folder's list: what the list holds for its pair now, before the end is sent, the row's own
     * record where the list doesn't show it yet, and a look at the rest (`FamilyLook`). One listed later is a share made since,
     * and stays. An end is never held up by the list: one that isn't read and checked within `limit` is judged by the newest
     * this phone has seen, and by its pair alone where the row has no record either.
     */
    func endsOf(_ grant: FamilyGrant, _ row: FamilyShareRow, within limit: Duration) async -> FamilyOwed {
        let workspaceId = row.workspaceId
        let digest = row.record.flatMap { try? shareRecordDigest(record: $0.signed) }
        let looked = await listWithin(limit) { try await self.lookedAt(workspaceId) }
        // Seen now: an older list served to the edit is refused, not taken for one without these.
        if let looked { try? sharesMarks.write(workspaceId, looked.mark) }
        var owed = FamilyOwed(looks: [FamilyLook(grant: grant)])
        let (through, held) = looked.map { ($0.list?.listVersion ?? 0, $0.list?.entries.map(\.digest) ?? []) } ?? newestSeen(workspaceId)
        if looked == nil, digest == nil {
            owed.ends = [FamilyEnd(grant)]
        } else {
            if through > 0 { owed.ends.append(FamilyEnd(grant, addedAt: through)) }
            if let digest, !held.contains(digest) { owed.ends.append(FamilyEnd(grant, digest: digest)) }
        }
        return owed
    }

    /* The folder's list read and checked, nothing kept or written: one to repair is repaired by the edit, once what an end takes off is owed. */
    private func lookedAt(_ workspaceId: String) async throws -> FamilySharesChecked {
        let read = try await readList(workspaceId)
        return try areaLedger.familySharesCheck(workspaceId: workspaceId, document: read.json, documentVersion: read.number,
                                                rosters: try await servedRosters(of: workspaceId), mark: try sharesMarks.read(workspaceId))
    }

    /*
     * A share or link that ended off its folder's list: `change` is what it takes off (`endsOf`), owed already by whoever ended
     * it. One that failed stays owed, for the next write or family check, and the end is then said not done. Whether it is off now.
     */
    func unlistFamilyShare(_ change: FamilyListChange, in workspaceId: String) async throws -> Bool {
        do {
            try await FamilySharesList.update(workspaceId, on: self, change: change)
            return true
        } catch {
            if endsSession(error) { throw error }
            return false
        }
    }

    /*
     * What is still owed the family's writable folders, tried again with every look (at each family check): an end or a share
     * pays only its own. Whether any is still due (`FamilyOwed.isDue`).
     */
    public func retryPendingRemovals(_ view: FamilyView) async throws -> Bool {
        var owed = false
        for area in view.areas where area.openable && area.write == .writable && !sharesPending.of(area.workspaceId).isEmpty {
            do {
                try await FamilySharesList.update(area.workspaceId, on: self, change: FamilyListChange(looks: sharesPending.of(area.workspaceId).looks.filter { !$0.underWay() }))
            } catch {
                if endsSession(error) { throw error }
            }
            owed = owed || sharesPending.of(area.workspaceId).isDue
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
