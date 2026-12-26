import Foundation
import HushOSCore

/*
 * The keys and names the server kept when someone else's move or rename replaced them (docs/drive-design.md, "Envelopes kept
 * after a move or a rename"; KeptPage in packages/drive/src/api.ts). Only the owner's device, or in a family folder a
 * manager's, is told there are any and served them. It opens them to see what they hold (`judgeKept` in the core, held to
 * kept-cases.json with the web's), confirms the items that are as they should be, and puts the others right without asking:
 * the right key back by a move, the name by a rename, then new keys.
 *
 * Run by the app after a sync, behind everything else. The Files extension and Finder's don't.
 */

/* An item this device put right: whose change it was when one person's alone, and nil when it names several, or nobody. */
public struct RestoredItem: Sendable, Equatable {
    public let ref: NodeRef
    public let by: String?
}

/*
 * What the last answer of a drive's feed said: whether anything is kept, whether a key change replaced something in it that is
 * still to be compared (Vault+Replaced), and the drive's change number then.
 */
struct KeptSaid: Equatable, Sendable {
    var kept: Bool
    var replaced = false
    let head: Int
}

/* Where the next pass over a drive's kept items goes on, and what the ones since its first page came to. */
struct KeptWalk: Sendable {
    /* The drive's change number as its first page was asked for. */
    let head: Int
    var after: String?
    /* Something was confirmed or put right, so the next look may find more to do. */
    var moved = false
    /* Items tried since its first page, over every pass: each once, so those that come to nothing never keep the ones behind them from their turn. */
    var tried: Set<String> = []
}

/* A page of kept items as the server sent it, beside what judges it: the rows a repair is made from. */
struct KeptRows: Decodable, Sendable {
    struct Name: Decodable, Sendable {
        let keyEpoch: UInt64
        let metadataVersion: UInt64
        let metadataEnvelope: String
        let metadataSigner: Signer?
        let metadataSignature: String?
        let metadataRekey: RekeyView?
    }
    struct Item: Decodable, Sendable {
        let node: NodeView
        let names: [Name]
    }
    let items: [Item]
    let above: [Item]
    let nextCursor: String?
}

struct KeptPage: Sendable {
    /* As the server sent it. */
    let text: String
    let rows: KeptRows
    let judged: KeptKeys
    private let places: KeptPlaces

    init(text: String, rows: KeptRows, judged: KeptKeys) {
        (self.text, self.rows, self.judged, places) = (text, rows, judged, KeptPlaces(rows))
    }

    func stamp(of id: String) -> UInt64 { places.stamp(of: id) }

    /* Whether a key change went by it, since nothing opened its key. */
    func isFrozen(_ id: String) -> Bool { places.path(of: id).first?.frozen == true }
    /* A folder above it is. */
    func inFrozen(_ id: String) -> Bool { places.path(of: id).dropFirst().contains { $0.frozen == true } }
}

/* Where a page's items are. */
struct KeptPlaces: Sendable {
    /* The page's rows, by lowercased id. */
    private let byId: [String: NodeView]

    init(_ rows: KeptRows) {
        byId = Dictionary((rows.above + rows.items).map { ($0.node.id.lowercased(), $0.node) }, uniquingKeysWith: { first, _ in first })
    }

    /* An item and the folders above it on the page, itself first. */
    func path(of id: String) -> [NodeView] {
        var path: [NodeView] = []
        var at: String? = id.lowercased()
        var seen: Set<String> = []
        while let next = at, seen.insert(next).inserted, let node = byId[next] {
            path.append(node)
            at = node.parentId?.lowercased()
        }
        return path
    }

    /* The newest change number among an item and the folders above it. */
    func stamp(of id: String) -> UInt64 { path(of: id).map { UInt64($0.changeSeq ?? 0) }.max() ?? 0 }
}

/* A refusal while judging that passes by itself (a family's keys changing, a folder not open yet): asked for again after a rest. */
struct KeptPassing: Error {
    let reason: any Error
}

/* What one pass may do: items put right, and items read by themselves (each up to twenty thousand rows). Past either, it stops. */
struct KeptBudget {
    var repairs = 0
    var alone = 0
    var spent: Bool { repairs >= Vault.keptRepairs || alone >= Vault.keptAlone }
}

/* The pass's budget is spent: it stops where it is, and the next goes on from the same page. */
struct KeptSpent: Error {}

/* An answer the core refuses to judge, or that doesn't read at all: nothing of it is acted on. */
struct KeptUnjudged: Error {
    let reason: any Error
}

/*
 * One of the pages of what is kept or replaced, refused by the server itself: that this isn't the account's to see (what anyone who
 * doesn't manage a family is told), that there is nothing of that name, or that it has no such route. Each in its own words, with
 * its code; the same status from anything in front of it is no answer.
 */
struct NotServed: Error, LocalizedError {
    let refusal: DriveAPIError
    var errorDescription: String? { refusal.errorDescription }

    static func asking(isolation: isolated (any Actor)? = #isolation, _ page: () async throws -> Data) async throws -> Data {
        do { return try await page() } catch let refusal as DriveAPIError {
            switch refusal {
            case .forbidden, .notFound, .server(501, _): throw NotServed(refusal: refusal)
            default: throw refusal
            }
        }
    }
}

struct KeptConfirmed: Decodable, Sendable {
    let id: String
    let status: String
    let reason: String?
}

extension NodeView {
    /* This row with a former name of its own in place of its name: as it is signed for when that one goes back. */
    func named(_ name: KeptRows.Name) -> NodeView {
        var row = NodeView(id: id, workspaceId: workspaceId, parentId: parentId, kind: kind, keyEpoch: keyEpoch, parentKeyEpoch: parentKeyEpoch,
                           keyEnvelope: keyEnvelope, metadataVersion: name.metadataVersion, metadataEnvelope: name.metadataEnvelope, currentVersion: currentVersion,
                           trashedAt: trashedAt, changeSeq: changeSeq, createdAt: createdAt, updatedAt: updatedAt)
        row.envelopeSuite = envelopeSuite
        row.metadataSigner = name.metadataSigner
        row.metadataSignature = name.metadataSignature
        row.metadataRekey = name.metadataRekey
        return row
    }
}

/*
 * What this device remembers of its looks at what is kept, by drive. Something nothing here can put right keeps the feed saying
 * `kept` for good, so a drive isn't read again until it changes (`head`), nor, in a busy one, before a rest (`until`); and an
 * item that was left isn't tried again as it was (its change number) for a while. Ids, numbers and times alone, in `state/`:
 * out of backups, and gone with the account at sign-out.
 */
struct KeptLooks {
    struct Left: Codable {
        let changeSeq: UInt64
        let until: Date
    }
    struct Drive: Codable {
        /* The drive's change number at the last look that could do nothing, or nil once one did something. */
        var head: Int?
        var until: Date?
        /* Something failed for a reason that passes with nothing in the drive changed: another look is due after the rest. */
        var retry: Bool?
        var left: [String: Left] = [:]
        /* What this device could open then, for what key changes replaced (Vault+Replaced): with another, `left` says nothing. */
        var reach: String?
    }

    /* After a look that changed something, and after one that didn't. */
    static let rest: TimeInterval = 30
    static let longRest: TimeInterval = 15 * 60
    /* An item that was refused or didn't open; and one no answer came for, which may be the connection's doing. */
    static let setAside: TimeInterval = 6 * 60 * 60
    static let aWhile: TimeInterval = 10 * 60
    private static let most = 500

    let session: CopySession
    var folder: URL? = nil
    var now: @Sendable () -> Date = { Date() }
    var file = "kept-looks.json"

    private func read() -> [String: Drive] {
        let url = (folder ?? Unbacked.state).appendingPathComponent(file)
        return (try? Data(contentsOf: url)).flatMap { try? JSONDecoder().decode([String: Drive].self, from: $0) } ?? [:]
    }

    private func change(_ workspaceId: String, _ edit: (inout Drive) -> Void) {
        session.whileOpen {
            var all = read()
            edit(&all[workspaceId.lowercased(), default: Drive()])
            _ = Unbacked.write(all, file, in: folder)
        }
    }

    /* Whether a drive whose change number is `head` is to be looked at. A clock set back never makes a rest longer than it is. */
    func due(_ workspaceId: String, at head: Int, reach: String? = nil) -> Bool {
        guard let drive = read()[workspaceId.lowercased()] else { return true }
        if rests(workspaceId) { return false }
        return drive.head != head || drive.left.values.contains { $0.until <= now() } || reach.map { $0 != drive.reach } ?? false
    }

    /* Whether a drive was looked at too short a time ago, whatever changed since. */
    func rests(_ workspaceId: String) -> Bool {
        guard let until = read()[workspaceId.lowercased()]?.until else { return false }
        return now() < until && until.timeIntervalSince(now()) <= Self.longRest
    }

    /* What this device can open now: with another than before, everything left is looked at again. */
    func reaches(_ workspaceId: String, _ reach: String) {
        guard read()[workspaceId.lowercased()]?.reach != reach else { return }
        change(workspaceId) { ($0.reach, $0.left, $0.head) = (reach, [:], nil) }
    }

    /* A look went through all there is. */
    func ended(_ workspaceId: String, at head: Int, moved: Bool) {
        change(workspaceId) {
            $0.head = moved || $0.retry == true ? nil : head
            $0.retry = nil
            $0.until = now().addingTimeInterval(moved ? Self.rest : Self.longRest)
            $0.left = $0.left.filter { $0.value.until > now() }
        }
    }

    func again(_ workspaceId: String) {
        change(workspaceId) {
            $0.retry = true
            $0.head = nil
        }
    }

    /* `stamp`: the newest change number among the item and the folders above it, so a folder put right frees it at once. */
    func leave(_ id: String, at stamp: UInt64, in workspaceId: String, for time: TimeInterval) { leave([id: stamp], in: workspaceId, for: time) }

    /* `time`: without one, for as long as they are as they are. */
    func leave(_ items: [String: UInt64], in workspaceId: String, for time: TimeInterval? = nil) {
        guard !items.isEmpty else { return }
        change(workspaceId) {
            for (id, stamp) in items { $0.left[id.lowercased()] = Left(changeSeq: stamp, until: time.map(now().addingTimeInterval) ?? .distantFuture) }
            while $0.left.count > Self.most, let first = $0.left.min(by: { $0.value.until < $1.value.until })?.key { $0.left[first] = nil }
        }
    }

    /* The items left as they are now, by id, with the change number each had. */
    func left(in workspaceId: String) -> [String: UInt64] {
        (read()[workspaceId.lowercased()]?.left ?? [:]).filter { $0.value.until > now() }.mapValues(\.changeSeq)
    }
}

extension Vault {
    /* The most of it one pass does: the pages it reads, and the items it puts right. The next goes on from there. */
    static let keptPages = 12
    static let keptRepairs = 20
    static let keptAlone = 100
    /* An item that changes as it is looked at is looked at again this often, then left for the next pass. */
    private static let keptTries = 3

    func heard(kept: Bool?, replaced: Bool? = nil, head: Int?, of workspaceId: String) {
        keptSaid[workspaceId.lowercased()] = head.map { KeptSaid(kept: kept ?? false, replaced: replaced ?? false, head: $0) }
    }

    private func keptDue(_ ws: String, _ said: KeptSaid) -> Bool {
        said.kept && (ws == workspace?.workspaceId.lowercased() || isFamilyWorkspace(ws)) && (keptWalks[ws] != nil || keptLooks.due(ws, at: said.head))
    }

    /* The drives whose feed said something is kept, and that this device hasn't looked through as they are now: its own first. */
    public func keptToCheck() async -> [String] {
        guard sessionEnded() == nil else { return [] }
        var due: [String] = []
        for (ws, said) in keptSaid {
            if keptDue(ws, said) { due.append(ws) } else if await replacedDue(ws, said) { due.append(ws) }
        }
        let own = workspace?.workspaceId.lowercased()
        return due.sorted { ($0 == own ? 0 : 1, $0) < ($1 == own ? 0 : 1, $1) }
    }

    /*
     * One pass over what is kept in a drive, and then over what key changes replaced in a family folder (Vault+Replaced): an item
     * has its own key back first. `walk` makes an item's key change, as a stopped share's (`changeKeys`), with the
     * lists that follow it. `restored` hears of each item put right, as soon as its key or its name is back.
     *
     * Nothing is held while a page is read and judged: the turn that writes and syncs share is taken for one item's move and
     * rename, and by a key change as any takes it. Cut off anywhere, the kept rows say the same to the next pass, here or on
     * another device.
     */
    public func checkKept(in workspaceId: String, walk: @Sendable (RekeyRoot) async -> KeyChange, restored: @Sendable (RestoredItem) async -> Void) async {
        let ws = workspaceId.lowercased()
        guard let said = keptSaid[ws], keptRunning.insert(ws).inserted else { return }
        defer { keptRunning.remove(ws) }
        if keptDue(ws, said) { await settleKept(in: ws, said, walk: walk, restored: restored) }
        await checkReplaced(in: ws, restored: restored)
    }

    private func settleKept(in ws: String, _ said: KeptSaid, walk: @Sendable (RekeyRoot) async -> KeyChange, restored: @Sendable (RestoredItem) async -> Void) async {
        var pass = keptWalks[ws] ?? KeptWalk(head: said.head)
        var budget = KeptBudget()
        do {
            for _ in 0 ..< Self.keptPages {
                let page = try await keptPage(in: ws, after: pass.after)
                // Stopped among this page's items: it is read again, what is left of it at its front.
                guard try await settle(page, in: ws, pass: &pass, budget: &budget, walk: walk, restored: restored) else { break }
                guard let next = page.rows.nextCursor else {
                    keptWalks[ws] = nil
                    keptLooks.ended(ws, at: pass.head, moved: pass.moved)
                    return
                }
                pass.after = next
            }
            keptWalks[ws] = pass
        } catch {
            // No answer, too many questions (429), the session over: the next sync goes on from the page this one was at. No
            // longer this device's to look at, or a server without it: nothing until its feed says so again.
            switch error {
            case is NotServed:
                (keptWalks[ws], keptSaid[ws]) = (nil, KeptSaid(kept: false, replaced: said.replaced, head: said.head))
            // Refused by the judge: it would be again. Nothing is decided, and it isn't asked for until the drive changes.
            case is KeptUnjudged:
                keptWalks[ws] = nil
                keptLooks.ended(ws, at: said.head, moved: false)
            // Passes by itself: nothing is decided, and the page is asked for again after the rest.
            case is KeptPassing:
                keptWalks[ws] = nil
                keptLooks.again(ws)
                keptLooks.ended(ws, at: said.head, moved: false)
            default: keptWalks[ws] = pass
            }
        }
    }

    /* What a page's verdicts ask for, done: false when the pass has put as many right as it may. */
    private func settle(_ page: KeptPage, in ws: String, pass: inout KeptWalk, budget: inout KeptBudget, walk: @Sendable (RekeyRoot) async -> KeyChange,
                        restored: @Sendable (RestoredItem) async -> Void) async throws -> Bool {
        let verdicts = page.judged.verdicts()
        var again: [KeptVerdict] = []
        var alone: Set<String> = []
        var right: [KeptVerdict] = []
        var broken: [KeptVerdict] = []
        var changing = false
        let left = keptLooks.left(in: ws)
        for verdict in verdicts {
            switch verdict.answer {
            // Tried as it is, and nothing came of it: not again for now, so it never holds up the others.
            case .repair, .wait(.alone):
                let id = verdict.id.lowercased()
                if pass.tried.contains(id) || left[id].map({ $0 == page.stamp(of: id) }) ?? false { continue }
            default: break
            }
            switch verdict.answer {
            case .confirm: right.append(verdict)
            case .repair: broken.append(verdict)
            case .wait(.alone):
                again.append(verdict)
                alone.insert(verdict.id)
            case .wait(.keyChange): changing = true
            case .wait, .stuck: break
            }
        }
        if !right.isEmpty {
            let results = try await confirm(right, in: ws)
            if results.contains(where: { $0.status == "confirmed" }) { pass.moved = true }
            let stale = Set(results.filter { $0.reason == "stale" }.map { $0.id.lowercased() })
            again += right.filter { stale.contains($0.id.lowercased()) }
        }
        // Another device's key change, or this one's the app's end cut short: walked to its end first, as any device may.
        if changing { if try await finishRunningChange(in: ws, walk: walk) { pass.moved = true } else { keptLooks.again(ws) } }
        for verdict in broken {
            if budget.spent { return false }
            budget.repairs += 1
            pass.tried.insert(verdict.id.lowercased())
            switch try await repair(verdict, on: page, in: ws, walk: walk, restored: restored) {
            case .done: pass.moved = true
            case .look: (pass.moved, again) = (true, again + [verdict])
            case .changed: again.append(verdict)
            case .left: break
            }
        }
        for verdict in again {
            if budget.spent { return false }
            pass.tried.insert(verdict.id.lowercased())
            // Only this device's own tries ran out, with nothing left out by the server: the page has all there is on the item.
            let own = alone.contains(verdict.id) ? keptItemPage(page: page.text, item: verdict.id) : nil
            do {
                if try await settleAlone(verdict, on: own, stamp: page.stamp(of: verdict.id), in: ws, budget: &budget, walk: walk, restored: restored) { pass.moved = true }
            } catch is KeptSpent {
                // Its turn wasn't over.
                pass.tried.remove(verdict.id.lowercased())
                pass.moved = true
                return false
            } catch {
                // Nor when its confirmation got no answer: the pass ends there, and the next asks again.
                pass.tried.remove(verdict.id.lowercased())
                throw error
            }
        }
        return true
    }

    /* One item by itself, read again as it is now: a few times while it goes on changing. Whether anything of it moved, or may soon. */
    private func settleAlone(_ asked: KeptVerdict, on own: String?, stamp: UInt64, in ws: String, budget: inout KeptBudget, walk: @Sendable (RekeyRoot) async -> KeyChange, restored: @Sendable (RestoredItem) async -> Void) async throws -> Bool {
        var moved = false
        var last: UInt64?
        for tried in 0 ..< Self.keptTries {
            if budget.spent { throw KeptSpent() }
            budget.alone += 1
            let page: KeptPage
            do { page = try await keptPage(in: ws, item: asked.id, own: tried == 0 ? own : nil) } catch {
                try await setAside(asked.id, at: stamp, after: error, in: ws)
                return moved
            }
            guard let verdict = page.judged.verdicts().first else { return moved }
            switch verdict.answer {
            case .confirm:
                let result = try await confirm([verdict], in: ws).first
                if result?.status == "confirmed" { return true }
                guard result?.reason == "stale" else { return moved }
            case .repair:
                if budget.repairs >= Self.keptRepairs { throw KeptSpent() }
                budget.repairs += 1
                switch try await repair(verdict, on: page, in: ws, walk: walk, restored: restored) {
                case .done: return true
                case .look: moved = true
                case .changed:
                    // Refused as changed and not changed: something here, not the item, and no reason to ask again at once.
                    if last == verdict.changeSeq {
                        keptLooks.leave(verdict.id, at: page.stamp(of: verdict.id), in: ws, for: KeptLooks.aWhile)
                        keptLooks.again(ws)
                        return moved
                    }
                    last = verdict.changeSeq
                case .left: return moved
                }
            // Its folder is put right with the rest of them, and the change to it frees this one. Till then, or for a while, it is
            // left, so items under a folder nothing can put right don't take up every pass.
            case .wait(.folder):
                keptLooks.leave(verdict.id, at: page.stamp(of: verdict.id), in: ws, for: KeptLooks.aWhile)
                return moved
            // It ends without touching the item.
            case .wait(.keyChange):
                keptLooks.leave(verdict.id, at: page.stamp(of: verdict.id), in: ws, for: KeptLooks.aWhile)
                keptLooks.again(ws)
                return moved
            case .wait, .stuck:
                // As much work as it was, and nothing to be done about it.
                keptLooks.leave(verdict.id, at: page.stamp(of: verdict.id), in: ws, for: KeptLooks.setAside)
                return moved
            }
        }
        // Still changing: the next look is soon.
        return true
    }

    /*
     * What went wrong with one item is that item's, and the rest goes on. Refused by the server as it stands, it would be again:
     * it is set aside until it changes, or for some hours. A key change running, or whatever the core or this vault refuses (a
     * folder not open yet, a family it can't write to just then), says nothing of the item and passes by itself: nothing is
     * remembered, and another look is due. The core refusing the item's own page is left for a while, as each such page is read
     * from the server and counts to the pass's limit. Thrown on only what every other would meet too (no answer, the session
     * over, too many questions, a folder this device may not write now), and the item is then set aside for a while, so no pass
     * ends at the same one again and again.
     */
    private func setAside(_ id: String, at stamp: UInt64, after error: Error, in ws: String) async throws {
        if endsPass(error) || FamilySync.transient(error) || error is KeptPassing { keptLooks.leave(id, at: stamp, in: ws, for: KeptLooks.aWhile) }
        else if refusesItem(error) { keptLooks.leave(id, at: stamp, in: ws, for: KeptLooks.setAside) }
        else { keptLooks.again(ws) }
        if endsPass(error) { throw error }
        _ = try await familyTarget(ws)
    }

    private func refusesItem(_ error: Error) -> Bool {
        switch error {
        case DriveAPIError.rotating, DriveAPIError.newerEnvelope, is KeptPassing: false
        case is KeptUnjudged, is NotServed, is DriveAPIError: true
        default: false
        }
    }

    func endsPass(_ error: Error) -> Bool {
        switch error {
        case DriveAPIError.notAuthenticated, DriveAPIError.server(429, _), is CatchingUp, is CancellationError: true
        default: FamilySync.unanswered(error)
        }
    }

    /*
     * A page of what is kept, read and judged away from this actor: opening everything on it can take a second, and an item by
     * itself ten. The keys it opens stay in the core. `own`: the page in hand already, which nothing is asked for.
     */
    func keptPage(in ws: String, after: String? = nil, item: String? = nil, own: String? = nil) async throws -> KeptPage {
        if let ended = sessionEnded() { throw ended }
        let family = isFamilyWorkspace(ws)
        let key: KeptWorkspaceKey?
        if family {
            // Not checked yet, or its keys on the move: for later, and no verdict of the judge's.
            _ = try await familyTarget(ws)
            key = nil
        } else {
            let own = try await loadWorkspace()
            guard own.workspaceId.lowercased() == ws, workspace != nil, let held = workspaceKeyData() else { throw CatchingUp() }
            key = KeptWorkspaceKey(version: own.grant?.workspaceKeyVersion ?? own.root?.parentKeyEpoch ?? 1, key: held)
        }
        let body = if let own { Data(own.utf8) } else { try await NotServed.asking { try await api.kept(workspaceId: ws, after: after, item: item) } }
        // Signed out, or another account's by now: nothing of the answer is opened.
        if let ended = sessionEnded() { throw ended }
        return try await Task.detached(priority: .utility) { [areaLedger] in
            let rows: KeptRows
            do { rows = try JSONDecoder().decode(KeptRows.self, from: body) } catch { throw KeptUnjudged(reason: error) }
            let page = String(decoding: body, as: UTF8.self)
            do {
                let judged = try key.map { try judgeKept(workspaceId: ws, workspaceKeys: [$0], page: page) }
                    ?? areaLedger.judgeKept(workspaceId: ws, page: page, tries: nil)
                return KeptPage(text: page, rows: rows, judged: judged)
            } catch let refused as CoreError where FamilyWords.message(of: refused) == keptPageRefusal() {
                // The judge's own refusal of the page: it would be again.
                throw KeptUnjudged(reason: refused)
            } catch { throw KeptPassing(reason: error) }
        }.value
    }

    /* These items' present keys and names are the ones they should have: what is kept of them can go. */
    private func confirm(_ verdicts: [KeptVerdict], in ws: String) async throws -> [KeptConfirmed] {
        if let ended = sessionEnded() { throw ended }
        // Decided as a family's write is, without its turn: nothing here is wrapped, and the server takes only what is as it was judged.
        return try await WriteIntent.$entry.withValue(WriteEntry()) {
            _ = try await familyTarget(ws)
            do { return try await api.confirmKept(workspaceId: ws, items: verdicts.map { ($0.id, $0.changeSeq) }) } catch DriveAPIError.server(let status, let words) {
                // No answer that says anything (a busy or failing server, too many questions, not this device's to ask): the
                // pass ends there, and the drive isn't taken for dealt with.
                if [0, 403, 404, 408, 429, 501].contains(status) || status >= 500 { throw DriveAPIError.server(status, words) }
                // Not for any one of them to answer for: they stay kept, the rest goes on, and the drive is looked at again.
                keptLooks.again(ws)
                return []
            }
        }
    }

    private enum Repaired {
        /* Put right, its new keys included, or owed to the next sync. */
        case done
        /* Its name is back: looked at once more, and confirmed. */
        case look
        /* It changed since it was judged. */
        case changed
        /* Not now. */
        case left
    }

    private func repair(_ verdict: KeptVerdict, on page: KeptPage, in ws: String, walk: @Sendable (RekeyRoot) async -> KeyChange,
                        restored: @Sendable (RestoredItem) async -> Void) async throws -> Repaired {
        guard case .repair(let key, let name, let newKeys, let by) = verdict.answer,
              let item = page.rows.items.first(where: { $0.node.id.lowercased() == verdict.id.lowercased() }),
              item.node.workspaceId.lowercased() == ws else { return .left }
        // Nothing is sealed in an item set aside: the change that gives it new keys puts its name back.
        let inChange = page.isFrozen(verdict.id) && newKeys && name != nil
        let alone = inChange ? nil : name
        // With no key put back, or a name to come, only the key change makes it whole: said once that is done.
        let whole = !inChange && key.map(\.back) ?? true
        let stamp = page.stamp(of: verdict.id)
        // In a folder that is set aside: nothing in it changes keys before the folder does, and that takes this one along.
        if page.inFrozen(verdict.id) {
            keptLooks.leave(verdict.id, at: stamp, in: ws, for: KeptLooks.setAside)
            return .left
        }
        // Set aside itself, and it opens after all: its new keys come from a change begun for that.
        let thawing = page.isFrozen(verdict.id)
        let id = verdict.id.lowercased()
        let family = isFamilyWorkspace(ws)
        let ref = NodeRef(workspaceId: ws, nodeId: id)
        // Already owed: changed at its own pace, with what else is (`OwedKeyChanges`).
        let owedBefore = !family && rotationsOwed.entries(in: ws).contains { $0.nodeId == id && (!thawing || $0.thaws == true) }
        var owed: UUID?
        if key?.back == true || alone != nil {
            var landed = false
            do {
                try await writing {
                    if newKeys, !family, !owedBefore { owed = rotationsOwed.add(id, in: ws, quietly: true, thawing: thawing) }
                    _ = try await familyTarget(ws)
                    var node = item.node
                    if let key, key.back {
                        node = try await putBack(node, key, on: page, in: ws)
                        landed = true
                    }
                    if let alone { try await nameBack(alone, of: item, to: node, as: page.judged.nameOf(nodeId: verdict.id), in: ws) }
                    landed = true
                }
            } catch {
                if landed, whole { await restored(RestoredItem(ref: ref, by: by)) }
                // Sent and unanswered, it may be back: its new keys stay owed. Refused, it isn't.
                if let owed, !landed, !FamilySync.transient(error) { rotationsOwed.remove([owed]) }
                if case DriveAPIError.stale = error { return .changed }
                try await setAside(verdict.id, at: stamp, after: error, in: ws)
                return .left
            }
            if whole { await restored(RestoredItem(ref: ref, by: by)) }
        } else if newKeys, !family, !owedBefore {
            owed = rotationsOwed.add(id, in: ws, quietly: true, thawing: thawing)
        }
        guard newKeys else {
            if landedAny(key, alone) { return .look }
            keptLooks.leave(verdict.id, at: stamp, in: ws, for: KeptLooks.setAside)
            return .left
        }
        if family {
            do {
                switch try await rekeyFamilyItem(id, in: ws, thawing: thawing) {
                case .rekeyed(let totals):
                    if !whole, landedAny(key, name), !(inChange && totals.aside) { await restored(RestoredItem(ref: ref, by: by)) }
                    return .done
                case .busy, .left: keptLooks.again(ws)
                case .top: keptLooks.leave(verdict.id, at: stamp, in: ws, for: KeptLooks.setAside)
                }
            } catch { try await setAside(verdict.id, at: stamp, after: error, in: ws) }
            return landedAny(key, alone) ? .done : .left
        }
        guard owed != nil else { return notRekeyed(verdict.id, at: stamp, landed: landedAny(key, alone), in: ws) }
        let change = await walk(root(of: id, in: ws))
        if case .stopped = change { return notRekeyed(verdict.id, at: stamp, landed: landedAny(key, alone), in: ws) }
        var aside = false
        if case .done(let outcome) = change { aside = outcome.aside }
        if !whole, landedAny(key, name), !(inChange && aside) { await restored(RestoredItem(ref: ref, by: by)) }
        return .done
    }

    private func landedAny(_ key: KeptKeyRepair?, _ name: UInt64?) -> Bool { key?.back == true || name != nil }

    /* Its keys are still to change: an owed one at its own pace (`OwedKeyChanges`), and looked at again here in some hours. */
    private func notRekeyed(_ id: String, at stamp: UInt64, landed: Bool, in ws: String) -> Repaired {
        if landed { return .done }
        keptLooks.leave(id, at: stamp, in: ws, for: KeptLooks.setAside)
        return .left
    }

    /*
     * The right key back, by an ordinary move: under the folder the item is in, or, when that one never opens, the top one: a
     * folder it was in before may be shared with other people by now. It names the row the present key was found wrong in, and never
     * says it is the same key. The row as the server has it then.
     */
    private func putBack(_ node: NodeView, _ key: KeptKeyRepair, on page: KeptPage, in ws: String) async throws -> NodeView {
        let top = (page.rows.above + page.rows.items).first { $0.node.parentId == nil }?.node.id
        guard let place = key.out ? top : node.parentId, place.lowercased() != node.id.lowercased() else { throw DriveAPIError.stale(Self.changedSinceOpened) }
        try await openFolderChain(place, in: ws)
        guard let parent = trustedRow(NodeRef(workspaceId: ws, nodeId: place)) else { throw DriveAPIError.stale(Self.changedSinceOpened) }
        let envelope: Data
        if isFamilyWorkspace(ws) {
            envelope = try await FamilyLocks.keys.holding(ws) {
                try await requireGuardKept(ws)
                return try areaLedger.putBackKept(workspaceId: ws, kept: page.judged, nodeId: node.id, parentId: parent.id, parentKeyEpoch: parent.node.keyEpoch)
            }
        } else {
            guard let parentKey = nodeKey(of: parent), parent.node.opens(under: parentKey) else { throw DriveAPIError.stale(Self.changedSinceOpened) }
            envelope = try page.judged.putBack(nodeId: node.id, parentId: parent.id, parentKey: parentKey, parentKeyEpoch: parent.node.keyEpoch)
        }
        try await sendingIntoFamily(ws)
        let wrapped = DriveAPI.Rewrapped(parentKeyEpoch: parent.node.keyEpoch, keyEnvelope: base64urlEncode(bytes: envelope), keyEpoch: node.keyEpoch,
                                         changeSeq: node.changeSeq)
        let moved = try await api.move(nodeId: node.id, workspaceId: ws, parentId: parent.id, wrapped: wrapped)
        takeAgain(moved.keeping(node.currentVersion))
        return moved
    }

    /*
     * A row this device just wrote a kept key or name back into, opened afresh: what was held of it was another key's, at the
     * same epoch. What it holds waits for the next sync, which opens it again under its folder's key.
     */
    private func takeAgain(_ node: NodeView) {
        // A row read since the server answered (a sync, another device's change) stays, with its key.
        if let held = opened[node.ref], node.isOlder(than: held.node) { return }
        opened[node.ref] = nil
        nodeKeys[node.ref] = nil
        ledgerOpened.remove(node.ref)
        _ = try? open(node, replacing: true)
    }

    /* A former name back, by an ordinary rename under the key `node` has now, signed by what its record was: never vouched for as this person's own. */
    private func nameBack(_ version: UInt64, of item: KeptRows.Item, to node: NodeView, as metadata: NodeMetadata?, in ws: String) async throws {
        guard let metadata else { throw DriveAPIError.stale(Self.changedSinceOpened) }
        let family = isFamilyWorkspace(ws)
        let key: Data
        if let parent = node.parentId, trustedRow(NodeRef(workspaceId: ws, nodeId: parent))?.node.keyEpoch != node.parentKeyEpoch {
            try await openFolderChain(parent, in: ws)
        }
        if family {
            let served = try node.servedKey()
            if !areaLedger.holdsKeyOf(workspaceId: ws, node: served) { areaLedger.forgetNodeKey(workspaceId: ws, nodeId: node.id) }
            _ = try areaLedger.openListedNode(workspaceId: ws, node: served)
            guard let held = try areaLedger.writableNodeKey(workspaceId: ws, nodeId: node.id) else { throw DriveAPIError.stale(Self.changedSinceOpened) }
            key = held.key
        } else {
            let ctx = NodeKeyContext(workspaceId: ws, nodeId: node.id, parentId: node.parentId ?? ws, parentKeyEpoch: node.parentKeyEpoch, keyEpoch: node.keyEpoch)
            key = try nodeOpen(ctx: ctx, parentKey: try parentKey(for: node), keyEnvelope: try base64urlDecode(value: node.keyEnvelope))
        }
        let source = version == item.node.metadataVersion ? item.node
            : item.names.first { $0.metadataVersion == version && $0.keyEpoch == item.node.keyEpoch }.map(item.node.named) ?? item.node
        let prior = try await priorMetadata(of: source, family: family)
        let next = node.metadataVersion + 1
        let sealed = try metadataSeal(ctx: MetadataContext(workspaceId: ws, nodeId: node.id, metadataVersion: next), nodeKey: key, metadata: metadata)
        let signature = try await signMetadata(workspaceId: ws, nodeId: node.id, kind: node.isFolder ? .folder : .file, version: next, envelope: sealed,
                                               signing: .after(prior))
        try await sendingIntoFamily(ws)
        let renamed = try await api.rename(nodeId: node.id, workspaceId: ws, metadataVersion: node.metadataVersion, keyEpoch: node.keyEpoch,
                                           metadataEnvelope: base64urlEncode(bytes: sealed), metadataSignature: signature, changeSeq: node.changeSeq)
        takeAgain(renamed.keeping(item.node.currentVersion))
    }

    /* A key change running in the drive that an item waits for, whoever began it, walked to its end. Whether it was. */
    private func finishRunningChange(in ws: String, walk: @Sendable (RekeyRoot) async -> KeyChange) async throws -> Bool {
        // A family's top folder changes keys with its member list, walked after each check; an item's, by its managers, then too.
        guard !isFamilyWorkspace(ws), let running = try await api.runningRotation(in: ws).rotation else { return false }
        var root = root(of: running.nodeId.lowercased(), in: ws)
        root.running = true
        if case .done = await walk(root) { return true }
        return false
    }
}

/*
 * What a key change opens with when an item's own keys don't. A device that still held a swapped key wrote under it, and only
 * the kept copy opens that, so nothing in an item is called broken before each was tried (docs/drive-design.md, "Envelopes
 * kept after a move or a rename"): what is kept in the drive, read once for a change when the first thing in it doesn't open,
 * and past the pages that covers, the item's own page and its folder's. A link's end is for good, so before one the item's own page is
 * always read, whatever the drive's feed said of anything being kept.
 *
 * Read never inside the change's turn: judging a page can take seconds.
 */
struct KeptSpares {
    private var drive: [KeptKeys]?
    /* Every page of the drive's was read, and judged to its end, so no item's own has more. */
    private var whole = false
    /*
     * An item as a row of it was, and nil for one whose row isn't at hand. What was read of it before someone changed it says
     * nothing of what that change replaced.
     */
    private struct Asked: Hashable {
        let id: String
        let changeSeq: Int?
        init(_ node: NodeView) { (id, changeSeq) = (node.id.lowercased(), node.changeSeq) }
        init(id: String) { (self.id, changeSeq) = (id.lowercased(), nil) }
    }
    /* By item, once its own page was read: empty where nothing is kept of it, or nothing this device may read or judge. */
    private var own: [Asked: [KeptKeys]] = [:]
    private var wantsDrive = false
    private var wantsOwn: Set<Asked> = []

    /* Asked for since the last `load`. */
    var wanted: Bool { wantsDrive || !wantsOwn.isEmpty }

    private static let most = 25
    /* The items read by themselves between two batches; the server answers 120 such questions a minute. */
    private static let atOnce = 40
    /* With `keptRest`, longer than the minute the server counts in. */
    private static let rests = 8

    /* What may open `node`, which doesn't by itself, or nil when it has to be read first (`load`). */
    mutating func around(_ node: NodeView) -> [KeptKeys]? {
        guard let drive else {
            wantsDrive = true
            return nil
        }
        let items = [Asked(node)] + (node.parentId.map { [Asked(id: $0)] } ?? [])
        return whole ? read(items) + drive : pages(of: items)
    }

    /* The item's own page first, and what else was read, or nil when that page has to be read first. */
    mutating func of(_ node: NodeView) -> [KeptKeys]? { pages(of: [Asked(node)]) }

    private mutating func pages(of items: [Asked]) -> [KeptKeys]? {
        let unread = items.filter { own[$0] == nil }
        guard unread.isEmpty else {
            wantsOwn.formUnion(unread)
            return nil
        }
        return read(items) + (drive ?? [])
    }

    /* What was read of these by themselves, as they are first: judged with the larger allowance, so it can hold a key the drive's pages don't. */
    private func read(_ items: [Asked]) -> [KeptKeys] {
        items.flatMap { item in (own[item] ?? []) + own.filter { $0.key.id == item.id && $0.key != item }.flatMap(\.value) }
    }

    mutating func load(_ vault: isolated Vault, in workspaceId: String, root: String) async throws {
        guard wanted else { return }
        let ws = workspaceId.lowercased()
        if wantsDrive, drive == nil {
            // The change's own top first, alone, with the judge's larger allowance.
            try await readOwn(Asked(id: root), vault, in: ws)
            var found: [KeptKeys] = []
            do {
                var after: String?
                // A page of several items the judge had too few tries for says so of each: one of them may have a key left on it.
                var judged = true
                for _ in 0 ..< Self.most {
                    let page = try await Self.page(vault, in: ws, after: after)
                    if !page.rows.items.isEmpty { found.append(page.judged) }
                    if page.judged.verdicts().contains(where: { if case .wait(.alone) = $0.answer { true } else { false } }) { judged = false }
                    after = page.rows.nextCursor
                    if after == nil {
                        whole = judged
                        break
                    }
                }
            } catch where Self.nothingThere(error) {
                // Not to be read at all: no item's own page is either.
                whole = !(error is KeptUnjudged)
            }
            drive = found
        }
        // Some at a time: what they open goes out before more is asked for, and the walk asks again for the rest.
        for item in wantsOwn.prefix(Self.atOnce) { try await readOwn(item, vault, in: ws) }
        (wantsDrive, wantsOwn) = (false, [])
    }

    private mutating func readOwn(_ item: Asked, _ vault: isolated Vault, in ws: String) async throws {
        guard own[item] == nil else { return }
        do {
            let page = try await Self.page(vault, in: ws, item: item.id)
            own[item] = page.rows.items.isEmpty ? [] : [page.judged]
        } catch where Self.nothingThere(error) { own[item] = [] }
    }

    /* A page, after a rest where too many were asked for in a minute: what was read before it stays, so the walk gets through however many there are. */
    private static func page(_ vault: isolated Vault, in ws: String, after: String? = nil, item: String? = nil) async throws -> KeptPage {
        for _ in 0 ..< rests {
            do { return try await vault.keptPage(in: ws, after: after, item: item) } catch DriveAPIError.server(429, _) {}
            try await Task.sleep(for: vault.keptRest)
        }
        return try await vault.keptPage(in: ws, after: after, item: item)
    }

    /* Nothing more to try: not this account's to read (a family's member), a server without it, or an answer the judge refuses. */
    private static func nothingThere(_ error: Error) -> Bool { error is NotServed || error is KeptUnjudged }
}

extension Array where Element == KeptKeys {
    /* The first of them that `open` gets an answer from. */
    func first<T>(_ open: (KeptKeys) throws -> T) -> T? {
        for kept in self { if let opened = try? open(kept) { return opened } }
        return nil
    }
}
