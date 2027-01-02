import Foundation
import HushOSCore

/*
 * What a member's batch of a key change replaced in a family folder, which the server keeps until the device of someone who
 * manages the family has compared it (docs/drive-design.md; ReplacedPage in packages/drive/src/api.ts, and the web's pass in
 * packages/drive/src/replaced.ts). Records that are the same are confirmed. An item where one isn't gets it back in a key change,
 * then is compared once more. The core compares, holds what goes back, and seals it (`AreaLedger.judgeReplaced`); here is what
 * is asked, read and sent.
 *
 * Run by the app after what moves and renames left (Vault+Kept), and as that is: a bounded pass, taken up again where it stopped.
 * The server keeps every row until an item is confirmed.
 */

/* What the family's sync knows that a comparison needs: who may have written what is there, and the keys this account has or had. */
public struct ReplacedGround: Sendable {
    let groupId: String
    let reader: RecordReader
    let writers: [GroupWriter]
    /* The present identity first. */
    let identities: [IdentityKeys]

    /* What this device can open and judge in the folder: another than before, and everything left is worth another look. */
    func reach(_ workspaceId: String, _ ledger: AreaLedger) throws -> String {
        guard let mine = identities.first else { throw CatchingUp() }
        return try ledger.replacedReachBy(workspaceId: workspaceId, keyVersion: mine.keyVersion, writers: writers)
    }
}

/* Where the next pass goes on from: a page, or the first one. */
struct ReplacedWalk: Sendable { let after: String? }

/* A page as the server sent it, beside its rows. */
private struct ReplacedPage: Sendable {
    let text: String
    let rows: KeptRows
    let next: String?
    let places: KeptPlaces

    init(_ body: Data) throws {
        rows = try JSONDecoder().decode(KeptRows.self, from: body)
        (text, next, places) = (String(decoding: body, as: UTF8.self), rows.nextCursor, KeptPlaces(rows))
    }

    /* The page for these of its items alone. */
    init(_ page: ReplacedPage, only ids: [String]) throws {
        guard let text = replacedPageOf(page: page.text, items: ids) else { throw KeptUnjudged(reason: DriveAPIError.server(502, "HushOS answered with no page.")) }
        try self.init(Data(text.utf8))
    }
}

/* One pass, as far as it is. */
private struct Comparison {
    let ws: String
    let ground: ReplacedGround
    /* Items earlier looks could do nothing about, each with the newest change number among it and the folders above it then. */
    let known: [String: UInt64]
    /* The same of this one, and those to look at again. */
    var left: [String: UInt64] = [:]
    var later: Set<String> = []
    var due: [String: (verdict: ReplacedVerdict, within: String?, by: String?)] = [:]
    /* Every item and folder a page had, for the one whose keys are changed. */
    var nodes: [String: NodeView] = [:]
    var bytes: UInt64 = 0
    var alone = 0
    /* Files are left for the next pass, which begins with this page again; or until they cost nothing to fetch. */
    var filesLeft = false
    var costly = false
    /* The store couldn't be reached, or another key change runs: another look is due though nothing in the folder changes. */
    var retry = false
    var more = false
    var moved = false

    mutating func leave(_ id: String, at stamp: UInt64?) {
        (left[id], due[id]) = (stamp, nil)
        if stamp == nil { later.insert(id) } else { later.remove(id) }
    }

    func isLeft(_ id: String) -> Bool { left[id] != nil || later.contains(id) }

    func isIn(_ id: String, _ folder: String) -> Bool {
        var seen: Set<String> = []
        var at = nodes[id]?.parentId
        while let next = at, seen.insert(next).inserted {
            if next == folder { return true }
            at = nodes[next]?.parentId
        }
        return false
    }
}

extension DriveAPI {
    /* A page of what members' batches replaced, as the server sent it: the core reads it whole. */
    func replaced(workspaceId: String, after: String?) async throws -> Data {
        try await performDataPublic(try requestPublic("/workspaces/\(workspaceId)/replaced", query: after.map { [URLQueryItem(name: "after", value: $0)] } ?? []), certain: true)
    }

    /* The same of these items alone, at most two hundred; a key change that runs asks so too. */
    func replaced(workspaceId: String, items: [String]) async throws -> Data {
        try await performDataPublic(try mutationPublic("/workspaces/\(workspaceId)/replaced/look", body: ["items": items]), certain: true)
    }

    /* Compared at these change numbers, and nothing of the items is lost. The server drops what it kept. */
    func confirmReplaced(workspaceId: String, items: [ItemAt]) async throws -> [KeptConfirmed] {
        struct Answer: Decodable { let results: [KeptConfirmed] }
        let wire = items.map { ["id": $0.id, "changeSeq": $0.changeSeq] as [String: Any] }
        // With their files' past keys: the server drops what it kept of those only then.
        let body = ["items": wire, "pastKeys": true] as [String: Any]
        return try await performPublic(try mutationPublic("/workspaces/\(workspaceId)/replaced/confirm", body: body), as: Answer.self).results
    }
}

extension Vault {
    /* What one pass takes on. A folder has any number of files, and reading them all at once, or changing the keys of each by itself, would hold up everybody in it. */
    static let replacedPages = 10
    static let replacedAlone = 100
    /* The most key changes of one pass: with more due, those in one folder are one change, the folder's. */
    static let replacedChanges = 25
    /* The most of the stored files it reads to tell two records apart, at a chunk each at the most. */
    static let replacedBytes: UInt64 = 256 << 20
    private static let replacedChunk: UInt64 = 8 << 20
    /*
     * How often one item is put right here before it is left as it is: a record replaced again and again would keep this phone at it
     * for as long as that goes on. A time nobody answered isn't one of them, nor one that found another key change running, nor one this
     * phone's own guard held back.
     */
    static let replacedRepairs = 3
    private static let replacedAsked = 200

    /* Whether what key changes replaced in a family folder is to be looked at now. */
    func replacedDue(_ ws: String, _ said: KeptSaid) async -> Bool {
        guard said.replaced, isFamilyWorkspace(ws) else { return false }
        // Only files are left there, and they still cost the person something to fetch.
        if replacedCostly[ws] == said.head, filesCost() { return false }
        // Nothing could go back, and a look would read the pages and the stored files for nothing: once the guard is stored.
        if heldByGuardLeft(ws) { return false }
        if replacedWalks[ws] != nil { return true }
        if replacedLooks.rests(ws) { return false }
        if replacedLooks.due(ws, at: said.head) { return true }
        // With more keys here, somebody's this device didn't know, or another member list, what was out of reach may not be.
        // The server is asked whom to trust for that, and every sync comes by here: no oftener than a look.
        let now = replacedLooks.now()
        if let probed = replacedProbed[ws], (0 ..< KeptLooks.longRest).contains(now.timeIntervalSince(probed)) { return false }
        guard identity != nil else { return false }
        let reach = try? await familyJudge?.replacedGround(in: ws).reach(ws, areaLedger)
        let due = reach.map { replacedLooks.due(ws, at: said.head, reach: $0) } ?? false
        if !due { replacedProbed[ws] = now }
        return due
    }

    /* One pass over a family folder. `restored` hears of each item put right. */
    func checkReplaced(in ws: String, restored: @Sendable (RestoredItem) async -> Void) async {
        guard let said = keptSaid[ws], await replacedDue(ws, said), let judge = familyJudge else { return }
        do {
            let ground = try await judge.replacedGround(in: ws)
            replacedLooks.reaches(ws, try ground.reach(ws, areaLedger))
            var pass = Comparison(ws: ws, ground: ground, known: replacedLooks.left(in: ws))
            let from = replacedWalks[ws]?.after
            var next = try await comparePages(from: from, &pass)
            if try await putBack(&pass, restored: restored) { next = from }
            // Nothing to go on with at once then.
            if pass.retry { replacedLooks.again(ws) }
            replacedCostly[ws] = pass.costly ? said.head : nil
            replacedLooks.leave(pass.left, in: ws)
            replacedWalks[ws] = pass.more && !pass.retry ? ReplacedWalk(after: next) : nil
            if replacedWalks[ws] == nil { replacedLooks.ended(ws, at: said.head, moved: pass.moved || pass.costly) }
        } catch {
            switch error {
            // No longer this device's to see, or a server from before it: nothing until its feed says so again.
            case is NotServed:
                (replacedWalks[ws], keptSaid[ws]) = (nil, KeptSaid(kept: said.kept, replaced: false, head: said.head))
            // No answer, too many questions, the session over: the next sync tries again.
            case _ where endsPass(error) || FamilySync.transient(error): break
            // Nothing was decided, and it is tried again after a rest.
            default:
                replacedWalks[ws] = nil
                replacedLooks.again(ws)
                replacedLooks.ended(ws, at: said.head, moved: false)
            }
        }
    }

    /* Page after page; where the next pass goes on. */
    private func comparePages(from: String?, _ pass: inout Comparison) async throws -> String? {
        var after = from
        for page in 1 ... Self.replacedPages {
            if let ended = sessionEnded() { throw ended }
            // Changed by someone meanwhile: judged once more from what is there now.
            let first = try await replacedPage(in: pass.ws, after: after)
            if try await compare(first, &pass) { _ = try await compare(try await replacedPage(in: pass.ws, after: after), &pass) }
            if pass.filesLeft { break }
            guard let next = first.next else { return nil }
            after = next
            if page == Self.replacedPages { break }
        }
        pass.more = true
        return after
    }

    private func replacedPage(in ws: String, after: String? = nil, items: [String]? = nil) async throws -> ReplacedPage {
        let body = try await NotServed.asking {
            if let items { try await api.replaced(workspaceId: ws, items: items) } else { try await api.replaced(workspaceId: ws, after: after) }
        }
        if let ended = sessionEnded() { throw ended }
        do { return try ReplacedPage(body) } catch { throw KeptUnjudged(reason: error) }
    }

    /* Judged away from this actor, as a page of what is kept is (`keptPage`). */
    private func judge(_ page: String, _ ground: ReplacedGround, in ws: String, changing: Bool) async throws -> [ReplacedLook] {
        try await Task.detached(priority: changing ? .userInitiated : .utility) { [areaLedger] in
            try areaLedger.judgeReplaced(groupId: ground.groupId, workspaceId: ws, reader: ground.reader, writers: ground.writers, grantees: ground.identities,
                                         page: page, changing: changing, cache: nil, halves: nil)
        }.value
    }

    /*
     * One page: what is the same is confirmed, and what isn't is due. True when an item on it changed meanwhile. `after`: the key
     * change that was to put these right is made.
     */
    private func compare(_ whole: ReplacedPage, _ pass: inout Comparison, after: Bool = false) async throws -> Bool {
        for row in whole.rows.above + whole.rows.items { pass.nodes[row.node.id] = row.node }
        let stamp = whole.places.stamp(of:)
        var new: [String] = []
        for id in whole.rows.items.map(\.node.id) {
            if pass.known[id] == stamp(id) { pass.leave(id, at: stamp(id)) } else { new.append(id) }
        }
        guard !new.isEmpty else { return false }
        let page = new.count == whole.rows.items.count ? whole : try ReplacedPage(whole, only: new)
        let looks: [ReplacedLook]
        do { looks = try await judge(page.text, pass.ground, in: pass.ws, changing: false) } catch {
            if let ended = sessionEnded() { throw ended }
            // The folder isn't open here yet, or the page can't be judged: nothing is decided.
            for id in new { pass.leave(id, at: nil) }
            return false
        }
        var verdicts: [ReplacedVerdict] = []
        var asks: [(id: String, changeSeq: UInt64, files: [AskedFile], weight: UInt64)] = []
        for look in looks {
            switch look {
            case .settled(let verdict): verdicts.append(verdict)
            case .files(let id, let changeSeq, let files):
                asks.append((id, changeSeq, files, files.reduce(0) { $0 + min($1.size, Self.replacedChunk) }))
            }
        }
        // Most settle for next to nothing, so those go first.
        for ask in asks.sorted(by: { $0.weight < $1.weight }) {
            let over = pass.bytes > 0 && pass.bytes + ask.weight > Self.replacedBytes
            if over { pass.filesLeft = true }
            let costly = filesCost()
            if costly { pass.costly = true }
            // The store couldn't be reached for one: no other is asked until the next look.
            if over || costly || pass.retry {
                pass.leave(ask.id, at: nil)
                continue
            }
            if let ended = sessionEnded() { throw ended }
            pass.bytes += ask.weight
            verdicts.append(try await askFiles(ask.files, of: ask.id, at: ask.changeSeq, in: pass.ws))
        }
        var again = false
        var fine: [ItemAt] = []
        for verdict in verdicts {
            let id = verdict.id
            (pass.left[id], pass.due[id]) = (nil, nil)
            pass.later.remove(id)
            switch verdict.answer {
            case .confirm: fine.append(ItemAt(id: id, changeSeq: verdict.changeSeq))
            case .putBack(_, _, _, let within, let by):
                // Not right after its key change either: once more at the next look, up to a point.
                if replacedTries[NodeRef(workspaceId: pass.ws, nodeId: id), default: 0] >= Self.replacedRepairs { pass.leave(id, at: stamp(id)) }
                else if after { pass.leave(id, at: nil) }
                else { pass.due[id] = (verdict, within, by) }
            case .wait(.fetch):
                pass.leave(id, at: nil)
                pass.retry = true
            case .wait(.alone) where page.rows.items.count > 1:
                // Too much to try for all of them at once, so each from what is here, by itself.
                pass.alone += 1
                if pass.alone <= Self.replacedAlone { again = try await compare(try ReplacedPage(page, only: [id]), &pass, after: after) || again }
                else {
                    pass.leave(id, at: nil)
                    pass.more = true
                }
            // Who wrote its name can't be told now, which nothing in the folder says once it can: at the next look, which nothing hurries.
            case .wait(.unchecked): pass.leave(id, at: nil)
            case .wait: pass.leave(id, at: stamp(id))
            }
        }
        return try await confirm(fine, &pass) || again
    }

    /* The stored files of an item, one after the other, until each says which record is its own. */
    private func askFiles(_ files: [AskedFile], of id: String, at changeSeq: UInt64, in ws: String) async throws -> ReplacedVerdict {
        func said(_ file: AskedFile, _ said: FileSaid) async throws -> FileStep {
            // A chunk is opened away from this actor.
            try await Task.detached(priority: .utility) { [areaLedger] in
                try areaLedger.replacedFile(workspaceId: ws, nodeId: id, changeSeq: changeSeq, versionId: file.versionId, said: said)
            }.value
        }
        for file in files {
            do {
                let address: URL?
                do { address = URL(string: try await api.versionURL(file.versionId, workspaceId: ws).url) } catch where Self.isGone(error) {
                    _ = try await said(file, .gone)
                    continue
                }
                guard let address else { break }
                var step = try await said(file, .begin)
                while case .read(let range) = step {
                    let bytes: Data?
                    do { bytes = try await api.range(address, range) } catch where Self.isGone(error) { bytes = nil }
                    if let ended = sessionEnded() { throw ended }
                    step = try await said(file, .bytes(bytes: bytes))
                }
            } catch {
                if let ended = sessionEnded() { throw ended }
                // Nothing is said of a file that couldn't be read, and nothing of its item is decided.
                break
            }
        }
        return try areaLedger.settleReplaced(workspaceId: ws, nodeId: id, changeSeq: changeSeq)
    }

    private static func isGone(_ error: Error) -> Bool {
        switch error {
        case DriveAPIError.notFound, DriveAPIError.server(404, _), DriveAPIError.server(416, _): true
        default: false
        }
    }

    private func confirm(_ items: [ItemAt], _ pass: inout Comparison) async throws -> Bool {
        var stale = false
        let ws = pass.ws
        for at in stride(from: 0, to: items.count, by: Self.replacedAsked) {
            if let ended = sessionEnded() { throw ended }
            let some = Array(items[at ..< min(at + Self.replacedAsked, items.count)])
            // Decided as a family's write is, without its turn: nothing here is wrapped, and the server takes only what is as it was judged.
            let results = try await WriteIntent.$entry.withValue(WriteEntry()) {
                _ = try await familyTarget(ws)
                return try await api.confirmReplaced(workspaceId: ws, items: some)
            }
            pass.moved = pass.moved || results.contains { $0.status == "confirmed" }
            stale = stale || results.contains { $0.reason == "stale" }
        }
        return stale
    }

    /* The key changes that put back what is due. True when some are left for the next pass, which begins where this one did. */
    private func putBack(_ pass: inout Comparison, restored: @Sendable (RestoredItem) async -> Void) async throws -> Bool {
        let ws = pass.ws
        let due = pass.due.keys.sorted().map { ReplacedDue(id: $0, within: pass.due[$0]?.within) }
        let targets = replacedTargets(due: due, parents: pass.nodes.mapValues(\.parentId), most: UInt32(Self.replacedChanges))
        var left = false
        changes: for (made, target) in targets.enumerated() {
            if let ended = sessionEnded() { throw ended }
            if made == Self.replacedChanges {
                (pass.more, left) = (true, true)
                break
            }
            let under = pass.due.keys.filter { $0 == target || pass.isIn($0, target) }.sorted()
            func tried() { for id in under { replacedTries[NodeRef(workspaceId: ws, nodeId: id), default: 0] += 1 } }
            let outcome: FamilyRekey
            do { outcome = try await rekeyFamilyItem(target, in: ws, thawing: pass.nodes[target]?.frozen == true, repair: true) } catch {
                if endsPass(error) || FamilySync.transient(error) || error is GuardError { throw error }
                tried()
                guard error is WalkStopped else { throw error }
                outcome = .left
            }
            switch outcome {
            case .rekeyed: tried()
            case .top:
                tried()
                for id in under { pass.leave(id, at: nil) }
                continue
            // One that runs, or can't finish, holds every other up. It can end with nothing changed in the folder, so another look is due either way.
            case .busy, .left:
                for id in under { pass.leave(id, at: nil) }
                pass.retry = true
                break changes
            }
            // Compared once more: what is right now is confirmed, and said to have been put back.
            let before = under.compactMap { id in pass.due[id].map { (id, $0.by) } }
            var asking = under
            while !asking.isEmpty {
                let some = Array(asking.prefix(Self.replacedAsked))
                let page = try await replacedPage(in: ws, items: some)
                _ = try await compare(page, &pass, after: true)
                // Fewer than were asked for, where there was too much around them all.
                guard let last = page.next ?? some.last else { break }
                asking.removeAll { $0 <= last }
            }
            for (id, by) in before {
                pass.due[id] = nil
                if pass.isLeft(id) { continue }
                pass.moved = true
                await restored(RestoredItem(ref: NodeRef(workspaceId: ws, nodeId: id), by: by))
            }
        }
        for id in pass.due.keys where !pass.isLeft(id) { pass.leave(id, at: nil) }
        return left
    }

    /*
     * Whether a walk goes on with nothing compared: where the server doesn't serve it (`NotServed`: a member's phone finishes a change
     * too), or nothing here can be. After any other answer, or none, the walk is tried again, and so where this phone may not write
     * to the family just then, its guard still being stored. A server that says one of these falsely gains delay and nothing more:
     * what was replaced stays until a manager's device has compared it.
     */
    func goesUncompared(_ error: Error) -> Bool {
        switch error {
        case is NotServed: true
        case is DriveAPIError, is GroupsAPIError, is GuardError: false
        default: !endsPass(error) && !FamilySync.transient(error)
        }
    }

    /*
     * In a family's key change: what a member's batch replaced of the items the next look is for goes back first, and then nothing is
     * given up on. Whether they were compared, so that the look is asked for anew.
     */
    func compareFirst(_ look: inout WalkLook) async throws -> Bool {
        let ws = look.workspaceId
        guard isFamilyWorkspace(ws), let judge = familyJudge, var items = look.walk.askCompared() else { return false }
        while true {
            do {
                let asked = items
                let (page, looks) = try await outsideWriteTurn {
                    let page = try await replacedPage(in: ws, items: asked)
                    if page.rows.items.isEmpty { return (page, [ReplacedLook]()) }
                    return (page, try await self.judge(page.text, try await judge.replacedGround(in: ws), in: ws, changing: true))
                }
                _ = try await familyTarget(ws)
                // The folders above as they are now: one that doesn't open may get its own key back.
                let shut = parentsFirst(page.rows.above.map(\.node)).ordered.filter { (try? open($0, replacing: true)) == nil }.map(\.id)
                let verdicts = looks.compactMap { look -> ReplacedVerdict? in if case .settled(let verdict) = look { verdict } else { nil } }
                try look.walk.compared(page: page.text, verdicts: verdicts, shut: shut)
            } catch DriveAPIError.server(429, _) {
                let rest = lookRest
                try await outsideWriteTurn { try await Task.sleep(for: rest) }
            } catch {
                if !goesUncompared(error) { throw error }
                _ = try await familyTarget(ws)
                // Not this account's to see, a server from before it, or nothing this device can compare: the walk goes on without.
                look.walk.refuseCompared()
                return true
            }
            guard let next = look.walk.askCompared() else { break }
            items = next
        }
        let step = look.walk.settleCompared()
        if !step.again.isEmpty { try await giveAgain(step.again, &look) }
        for at in stride(from: 0, to: step.confirm.count, by: Self.replacedAsked) {
            _ = try await api.confirmReplaced(workspaceId: ws, items: Array(step.confirm[at ..< min(at + Self.replacedAsked, step.confirm.count)]))
        }
        return true
    }
}

extension FamilySync {
    public func replacedGround(in workspaceId: String) async throws -> ReplacedGround {
        guard let (groupId, writers) = try await judgingWriters(in: workspaceId) else { throw FamilyFailure(message: Provenance.couldNotCheck) }
        return ReplacedGround(groupId: groupId, reader: try await reader(), writers: writers, identities: try await vault.allIdentities())
    }
}
