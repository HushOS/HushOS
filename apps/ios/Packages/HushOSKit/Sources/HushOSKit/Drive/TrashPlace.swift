import Foundation

/*
 * One Trash for My files and for the family folders (App/Drive/RecentsView.swift TrashView): what differs between
 * them is the place, given to the same screen. How a run goes (what is asked for, in what order, when it stops), what
 * Empty Trash takes and leaves, and the words that differ are here, so the tests can reach them; the requests are
 * Vault's, through the gate of the workspace each item is in. The web's twin is lib/drive/trash-place.ts.
 */
public enum TrashPlace: Hashable, Sendable {
    case mine
    /* Every folder of this family together. */
    case family(String)

    public var groupId: String? {
        if case .family(let id) = self { return id }
        return nil
    }
}

/* Why a row can't be restored or deleted on this phone. */
public enum TrashRefused: Sendable, Equatable {
    /* Its folder's keys changed: opening the folder checks them again. */
    case keysChanged
    /* They couldn't be checked here at all. */
    case readOnly
}

public struct TrashRow: Sendable, Identifiable {
    public let item: Opened
    /* The folder it was in is in the Trash too: it can only go back to the top of its place. */
    public let parentTrashed: Bool
    /* The folders above it, nearest first, as far as this phone knows them. */
    public let above: [Opened]
    /* Whether this person may delete it for good, as the server says: the owner or a family manager, others only what is theirs alone. */
    public let mayDelete: Bool
    public var id: String { item.id }

    public init(item: Opened, parentTrashed: Bool, above: [Opened] = [], mayDelete: Bool = true) {
        self.item = item
        self.parentTrashed = parentTrashed
        self.above = above
        self.mayDelete = mayDelete
    }

    func inside(_ ids: Set<String>) -> Bool { above.contains { ids.contains($0.id) } }
}

/* A trashed row that didn't open here, so isn't listed: which, and the folders the server says are above it. */
public struct UnreadTrash: Sendable, Equatable {
    public let id: String
    public let above: Set<String>

    public init(id: String, above: Set<String>) {
        self.id = id
        self.above = above
    }
}

/*
 * A Trash as it was read: newest first. What is missing from it is of two kinds, which Empty Trash treats differently: a
 * whole family folder that didn't open (`unopened`: nothing in it is asked for, so all of it stays), and single rows that
 * didn't in a folder that did (`unread`: one inside a folder that is deleted goes with it).
 */
public struct TrashList: Sendable {
    public var rows: [TrashRow]
    public var unopened: Bool
    public var unread: [UnreadTrash]

    public init(rows: [TrashRow] = [], unopened: Bool = false, unread: [UnreadTrash] = []) {
        self.rows = rows
        self.unopened = unopened
        self.unread = unread
    }

    /* Nothing in it, and nothing missing from it. */
    public var isEmpty: Bool { rows.isEmpty && !unopened && unread.isEmpty }

    /* How many items are in it by themselves (not with a folder that is too), what doesn't open here included. */
    public var count: Int { rows.filter { !$0.parentTrashed }.count + unread.count }

    /* Several folders' Trash as one list, newest first, with all that is missing from any of them. */
    public static func joined(_ lists: [TrashList]) -> TrashList {
        TrashList(rows: lists.flatMap(\.rows).sorted { Opened.byTrashed($0.item, $1.item) }, unopened: lists.contains(where: \.unopened),
                  unread: lists.flatMap(\.unread))
    }
}

/*
 * A place's Trash as its screen has it: the server's list, and this phone's copy of it until that is read. The copy is only
 * looked at: what is restored, deleted, emptied and counted is the server's list alone (`list`, `taking`).
 */
public struct TrashRead: Sendable {
    public private(set) var list = TrashList()
    private var kept: TrashList?
    /* Whether the server's list was ever read. */
    public private(set) var loaded = false
    public init() {}

    /* What is on screen. */
    public var rows: [TrashRow] { loaded ? list.rows : kept?.rows ?? [] }

    public mutating func show(_ list: TrashList) { (self.list, kept, loaded) = (list, nil, true) }
    public mutating func showKept(_ list: TrashList) { if !loaded { kept = list } }
    public mutating func dropKept() { kept = nil }
    /* The server said that nothing is left in it: read, and empty. */
    public mutating func emptied() { show(TrashList()) }

    /* Of the rows asked for, those a run may take: never this phone's own copy, nor one under way already. */
    public func taking(_ asked: [TrashRow], working: Set<String>) -> [TrashRow] { loaded ? asked.filter { !working.contains($0.id) } : [] }

    public mutating func drop(_ ids: Set<String>) {
        list.rows.removeAll { ids.contains($0.id) }
        kept?.rows.removeAll { ids.contains($0.id) }
    }
}

/*
 * Whether a row may be restored or deleted from `place` now, as the screens know it: My files' Trash reaches this account's
 * own drive and nothing else, the family's only that family's folders, and those only while this phone may write there. A
 * family that gives no answer keeps its rows on screen but takes no write: `writableArea` needs an accepted check.
 * `group`: the family the row's workspace is a folder of; `own`: this account's workspace, once known.
 */
public enum TrashGate {
    public static func mayWrite(_ item: Opened, in place: TrashPlace, group: String?, own: String?, state: FamilyState?) -> Bool {
        switch place {
        case .mine: group == nil && (own == nil || own?.lowercased() == item.node.workspaceId.lowercased())
        case .family(let id): group?.lowercased() == id.lowercased() && state?.writableArea(item.node.workspaceId) != nil
        }
    }
}

// MARK: - Runs

public enum TrashRuns {
    /* How one request went. `stopped`: the session or the family it was for is over, so nothing after it is sent or said. */
    public enum Sent: Sendable, Equatable {
        case done
        case failed(String)
        /* No network: every later request would fail the same way, so none is sent. */
        case offline(String)
        case stopped
    }

    public struct Restored: Sendable {
        public var back: [TrashRow] = []
        /* Back, but at the top of their place: their own folder is still in the Trash. */
        public var moved: [TrashRow] = []
        public var failed: [(row: TrashRow, reason: String)] = []
        public var stopped = false
    }

    /*
     * Puts rows back one after another, shallowest first, so a folder comes back before what was trashed inside it:
     * a row whose trashed folders all came back in this run goes home, one whose folder is still in the Trash goes to
     * the top of its place (`toTop`). The server's own word that its folder is in the Trash counts over a folder held here
     * from before it was: the sheet offers the top on that word, and in place it would be refused.
     */
    @MainActor public static func restore(
        _ rows: [TrashRow], send: (_ row: TrashRow, _ toTop: Bool) async -> Sent, landed: (TrashRow) -> Void = { _ in }
    ) async -> Restored {
        var run = Restored()
        var back: Set<String> = []
        var offline: String?
        for row in rows.sorted(by: { $0.above.count < $1.above.count }) {
            if let offline { run.failed.append((row, offline)); continue }
            let known = row.above.filter { $0.node.trashedAt != nil }
            let unseen = row.parentTrashed && known.isEmpty && !row.above.contains { back.contains($0.id) }
            let toTop = unseen || !known.allSatisfy { back.contains($0.id) }
            switch await send(row, toTop) {
            case .done:
                back.insert(row.id)
                run.back.append(row)
                if toTop { run.moved.append(row) }
                landed(row)
            case .failed(let reason): run.failed.append((row, reason))
            case .offline(let reason):
                run.failed.append((row, reason))
                offline = reason
            case .stopped:
                run.stopped = true
                return run
            }
        }
        return run
    }

    /* What is asked for: a row inside another of them goes with it. */
    public static func tops(_ rows: [TrashRow]) -> [TrashRow] {
        let ids = Set(rows.map(\.id))
        return rows.filter { !$0.inside(ids) }
    }

    public struct Purged: Sendable {
        /* Every row given that is deleted now, those inside a deleted folder included. */
        public var gone: Set<String> = []
        public var reason: String?
        public var stopped = false
    }

    /* Deletes rows forever one after another; `progress` hears each request's row before it goes, `landed` what went with it. */
    @MainActor public static func purge(
        _ rows: [TrashRow], send: (TrashRow) async -> Sent, starting: (TrashRow, _ done: Int, _ of: Int) -> Void = { _, _, _ in },
        landed: (Set<String>) -> Void = { _ in }
    ) async -> Purged {
        var run = Purged()
        let tops = tops(rows)
        for (index, row) in tops.enumerated() {
            starting(row, index, tops.count)
            switch await send(row) {
            case .done:
                let went = Set(rows.filter { $0.id == row.id || $0.inside([row.id]) }.map(\.id))
                run.gone.formUnion(went)
                landed(went)
            case .failed(let reason): run.reason = run.reason ?? reason
            case .offline(let reason):
                run.reason = run.reason ?? reason
                return run
            case .stopped:
                run.stopped = true
                return run
            }
        }
        return run
    }

    /* My files' Trash emptied by the server a batch at a time, until nothing is left or nothing moves: whether nothing is. */
    @MainActor public static func drain(_ batch: () async throws -> EmptyTrashResult?) async rethrows -> Bool {
        while let step = try await batch() {
            if step.remaining == 0 { return true }
            if step.purged == 0 { return false }
        }
        return false
    }
}

// MARK: - Empty Trash

/*
 * What Empty Trash takes and what stays: only rows in folders this phone may write, and only those this person may delete for
 * good. `changeable`: what may be restored, theirs to delete or not.
 */
public struct EmptyTrashPlan: Sendable {
    public let changeable: [TrashRow]
    public let going: [TrashRow]
    public let stays: Int
    /* What stays too: in folders this phone can change, but not this person's to delete. */
    public let others: Int
    /* Some of what stays is in a folder whose keys changed. */
    public let keysChanged: Bool
    /* A whole family folder couldn't be opened here: nothing in it is asked for. */
    public let unopened: Bool
    public let unread: [UnreadTrash]

    public init(_ listing: TrashList, refused: (TrashRow) -> TrashRefused?) {
        unread = listing.unread
        changeable = listing.rows.filter { refused($0) == nil }
        going = changeable.filter(\.mayDelete)
        stays = listing.rows.count - changeable.count
        others = changeable.count - going.count
        keysChanged = listing.rows.contains { refused($0) == .keysChanged }
        unopened = listing.unopened
    }

    /* Rows that didn't open here and are inside one of `ids`: deleted with it. */
    func unreadInside(_ ids: Set<String>) -> Int { unread.filter { !$0.above.isDisjoint(with: ids) }.count }
}

/*
 * What Empty trash asks about where the Trash isn't on screen: its list and what waits there from links, both read for this question.
 * `read` is nil where the list couldn't be read now, whatever an earlier read left: the question names no number then, as all of it
 * goes. Without an answer on what waits there is no question, and nothing is deleted.
 */
public struct EmptyTrashAsk: Sendable {
    public let plan: EmptyTrashPlan
    public let waiting: Int

    @MainActor public static func of(read: () async -> TrashList?, waiting: () async -> Int?, refused: (TrashRow) -> TrashRefused?) async -> EmptyTrashAsk? {
        let list = await read() ?? TrashList()
        // After the list: what waits in a folder that came meanwhile counts too.
        guard let files = await waiting() else { return nil }
        return EmptyTrashAsk(plan: EmptyTrashPlan(list, refused: refused), waiting: files)
    }
}

// MARK: - Words

/* The words that differ between the two, and those about what stays (the web's, with "this phone"; Android says the same). */
public enum TrashWords {
    private static func items(_ n: Int) -> String { n == 1 ? "1 item" : "\(n) items" }
    static let openToCheck = "If a folder’s keys changed, check it again."

    public static let kept = "Items are deleted for good after 30 days."
    public static let empty = "Items stay here for 30 days."

    /* Under the list, while rows in it offer nothing or folders are missing from it; nil when there is nothing to explain. */
    public static func stays(_ plan: EmptyTrashPlan) -> String? {
        var parts: [String] = []
        if plan.stays > 0 {
            parts.append("Items this device can’t change stay up to 30 days.")
            if plan.keysChanged { parts.append(openToCheck) }
        }
        if plan.others > 0 { parts.append("Only a family manager can delete what others added or changed.") }
        if plan.unopened { parts.append("Some family folders couldn’t be opened, so their Trash isn’t shown.") }
        if !plan.unread.isEmpty { parts.append("\(items(plan.unread.count)) couldn’t be opened on this phone, so \(plan.unread.count == 1 ? "it isn’t" : "they aren’t") shown here.") }
        return parts.isEmpty ? nil : parts.joined(separator: " ")
    }

    /* Added when some of what is picked isn't this person's to delete. */
    public static func othersStay(_ n: Int) -> String? { n > 0 ? "\(items(n)) others added or changed \(n == 1 ? "stays" : "stay")." : nil }

    /* What Delete forever says before it deletes the picked `rows` that may go. */
    public static func delete(picked rows: [TrashRow], in place: TrashPlace) -> String {
        let going = rows.filter(\.mayDelete)
        return [delete(going, in: place), othersStay(rows.count - going.count)].compactMap { $0 }.joined(separator: " ")
    }

    /* What Delete forever says before it deletes `rows`. */
    public static func delete(_ rows: [TrashRow], in place: TrashPlace) -> String {
        let one = rows.count == 1
        let after = "This can’t be undone."
        let folder = rows.contains(where: \.item.isFolder)
        if place == .mine {
            return folder ? "Everything inside goes too. \(after)" : after
        }
        return (folder ? "Everything inside goes too, for everyone in the family. "
            : one ? "It’s deleted for everyone in the family. " : "They’re deleted for everyone in the family. ") + after
    }

    /* Whether there is anything to delete: in My files what didn't open here too, which the server's batches take with the rest. */
    /* Not with others' items there: it could empty only some of it. */
    public static func empties(_ plan: EmptyTrashPlan, in place: TrashPlace) -> Bool {
        plan.others == 0 && (!plan.going.isEmpty || (place == .mine && !plan.unread.isEmpty))
    }

    public static func emptyTitle(_ plan: EmptyTrashPlan, in place: TrashPlace) -> String {
        let count = plan.going.count + (place == .mine ? plan.unread.count : 0)
        if place == .mine, count == 0 { return "Empty the Trash?" }
        if count == 1 { return "Delete this item forever?" }
        if place == .mine { return "Delete all \(count) items forever?" }
        return plan.stays == 0 && !plan.unopened && plan.unread.isEmpty ? "Delete all \(count) items forever?" : "Delete \(count) items forever?"
    }

    /* What Delete All says: what goes and for whom, and what stays. */
    public static func emptying(_ plan: EmptyTrashPlan, in place: TrashPlace) -> String {
        // Asked where its list isn't on screen, before it was read.
        if place == .mine, plan.going.isEmpty, plan.unread.isEmpty { return "Everything in the Trash is deleted for good. This can’t be undone." }
        // My files' is emptied by the server whole, with what this phone can't list.
        if place == .mine, !plan.unread.isEmpty {
            let one = plan.unread.count == 1, shut = "\(items(plan.unread.count)) this phone couldn’t open"
            let folders = plan.going.filter(\.item.isFolder)
            var parts: [String] = []
            if !folders.isEmpty { parts.append("Everything inside goes too.") }
            parts.append(plan.going.isEmpty ? "\(shut) \(one ? "is" : "are") deleted for good." : "\(shut) \(one ? "goes" : "go") too.")
            return (parts + ["This can’t be undone."]).joined(separator: " ")
        }
        var parts = [delete(plan.going, in: place)]
        if plan.stays > 0 { parts.append("\(items(plan.stays)) this device can’t change \(plan.stays == 1 ? "stays" : "stay").") }
        let inside = plan.unreadInside(Set(plan.going.map(\.id))), left = plan.unread.count - inside
        if inside > 0 { parts.append("\(items(inside)) this phone couldn’t open \(inside == 1 ? "goes with its folder" : "go with their folders").") }
        if left > 0 { parts.append("\(items(left)) this phone couldn’t open \(left == 1 ? "stays" : "stay").") }
        if plan.unopened { parts.append("Trash in family folders that couldn’t be opened stays.") }
        return parts.joined(separator: " ")
    }

    /*
     * What is said once Delete All has run: "Trash emptied" only when nothing can be left, so never with something
     * this phone can't change or couldn't open, nor after a deletion that failed.
     */
    public static func emptied(_ plan: EmptyTrashPlan, gone: Set<String>) -> String {
        let failed = plan.going.filter { !gone.contains($0.id) }.count
        var left: [String] = []
        if plan.stays > 0 { left.append("\(items(plan.stays)) this device can’t change \(plan.stays == 1 ? "is" : "are") still there.") }
        if let others = othersStay(plan.others) { left.append(others) }
        let unread = plan.unread.count - plan.unreadInside(gone)
        if unread > 0 { left.append("\(items(unread)) this phone couldn’t open \(unread == 1 ? "is" : "are") still there.") }
        if plan.unopened { left.append("Trash in family folders that couldn’t be opened is still there.") }
        if failed > 0 { return (["\(failed) of \(items(plan.going.count)) couldn’t be deleted. Try again."] + left).joined(separator: " ") }
        return left.isEmpty ? "Trash emptied" : left.joined(separator: " ")
    }

    /* "One went back to Family: its folder is still in the Trash." `tops`: where each went. */
    public static func restored(_ count: Int, movedTo tops: [String]) -> String {
        let text = "\(items(count)) restored"
        if tops.isEmpty { return text }
        let top = Set(tops).count == 1 ? tops[0] : "their family folders"
        return text + (tops.count == 1 ? ". One went back to \(top): its folder is still in the Trash."
            : ". \(tops.count) went back to \(top): their folders are still in the Trash.")
    }

    /* A failure the general words say badly: a key change that hasn't reached the folder. Nil for any other. */
    public static func problem(_ error: Error) -> String? {
        if case DriveAPIError.rotating = error { return FamilyWords.keyChangeWait }
        return nil
    }
}
