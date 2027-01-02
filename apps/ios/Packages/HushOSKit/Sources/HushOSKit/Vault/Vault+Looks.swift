import Foundation
import HushOSCore

/*
 * The items a key change couldn't re-key, looked at with everything kept for them (docs/drive-design.md, "Items that don't open in
 * a key change"). An item whose key opens gets new keys, with what opens with nothing taken along as it is, or an earlier name put
 * back; one whose key opens with nothing is set aside, and the change closes around it. What is decided is decided in the core
 * (`WalkLooks`), held to the web by look-cases.json; here is what is asked, sent and opened. Only the owner's device, or in a family
 * folder a manager's, is served a look: anyone else's walk goes past such items, for theirs to finish.
 */
struct WalkLook {
    let workspaceId: String
    let rootId: String
    /* Which change this is of: a walk that goes on in a later turn keeps what its looks said, another change begins afresh. */
    let targetEpoch: UInt64
    /* The signing key in use as its looks were judged: another since, and they are judged again. */
    let signer: String?
    let walk: WalkLooks
    /* Items given a key again: no work, so asked for by themselves and sent first, the one above before what is in it. */
    var extra: [RotationWorkNode] = []
    /* The change's own item was set aside. */
    var ownAside = false
    /* What the server last answered `unsupported`, at the change number it was sent at (`updateFinishes`). */
    private(set) var unsupported: [String: Int] = [:]

    init(in workspaceId: String, of rootId: String, to targetEpoch: UInt64, signer: String? = nil) {
        self.signer = signer
        (self.workspaceId, self.rootId, self.targetEpoch) = (workspaceId.lowercased(), rootId.lowercased(), targetEpoch)
        walk = WalkLooks(workspaceId: self.workspaceId, rootId: self.rootId, targetEpoch: targetEpoch)
    }

    func isOf(_ rootId: String, _ targetEpoch: UInt64) -> Bool { self.rootId == rootId.lowercased() && self.targetEpoch == targetEpoch }

    /* The walk couldn't re-key it. Whether a look at it is still to come. */
    @discardableResult
    func failed(_ node: NodeView) -> Bool { walk.failed(id: node.id, changeSeq: UInt64(node.changeSeq ?? 0)) }

    /* A folder nothing here opens, of which the walk has no row. */
    func shut(_ folderId: String) { _ = walk.failed(id: folderId, changeSeq: nil) }

    /* The same for a folder in a family's change: owed a key before the change may end. */
    func owes(_ folderId: String) { _ = walk.shut(id: folderId) }

    func parts(of node: NodeView) -> LookedParts? { walk.parts(id: node.id, changeSeq: UInt64(node.changeSeq ?? 0)) }

    /*
     * What only a manager's device may send comes from a look, which the server gives no other: a member's phone hears `unsupported`
     * only of what a newer version of the app sends otherwise. Not of a file sent with a past key or an earlier version that nothing
     * here opened (`missing`): a manager's device can go on with it, so it is looked at.
     */
    mutating func answered(_ results: [RotationResults.Result], of sent: [RotationWorkNode], missing: Set<String> = []) {
        for result in results {
            let id = result.id.lowercased()
            let refused = result.status == "unsupported" ? sent.first { $0.node.id.lowercased() == id }?.node : nil
            if let refused, missing.contains(id) {
                unsupported[id] = nil
                failed(refused)
            } else { unsupported[id] = refused.map { $0.changeSeq ?? 0 } }
        }
    }
}

/* A look as the server sent it, beside what judges it. */
private struct LookRows: Decodable, Sendable {
    let items: [KeptRows.Item]
    let above: [KeptRows.Item]
}

struct FreezeOutcome: Decodable, Sendable {
    let id: String
    let status: String
    var changeSeq: UInt64? = nil
}

extension DriveAPI {
    /* Named items with all that is kept for them and the folders above, as the server sent it. */
    func lookAt(workspaceId: String, _ ask: LookAsk) async throws -> Data {
        let had = ask.had.map { ["nodeId": $0.nodeId, "keyEpoch": $0.keyEpoch, "changeSeq": $0.changeSeq] as [String: Any] }
        return try await performDataPublic(try mutationPublic("/workspaces/\(workspaceId)/kept/look", body: ["items": ask.items, "had": had]), certain: true)
    }

    /* Items of the running change as its work has them, whether or not they are work: two hundred to a request. */
    func rotationItems(workspaceId: String, nodeId: String, items: [String]) async throws -> [RotationWorkNode] {
        struct Answer: Decodable { let nodes: [RotationWorkNode] }
        var nodes: [RotationWorkNode] = []
        for start in stride(from: 0, to: items.count, by: 200) {
            let some = Array(items[start ..< min(start + 200, items.count)])
            nodes += try await performPublic(try mutationPublic("/nodes/\(nodeId)/rotation/items", query: [knowsPastKeys], body: ["workspaceId": workspaceId, "items": some]), as: Answer.self).nodes
        }
        return nodes
    }

    /* Sets items of the running change aside, each as it was at the change number given. */
    func freezeNodes(workspaceId: String, nodeId: String, items: [ItemAt]) async throws -> [FreezeOutcome] {
        struct Answer: Decodable { let results: [FreezeOutcome] }
        let nodes = items.map { ["id": $0.id, "changeSeq": $0.changeSeq] as [String: Any] }
        return try await performPublic(try mutationPublic("/nodes/\(nodeId)/rotation/freeze", body: ["workspaceId": workspaceId, "nodes": nodes]), as: Answer.self).results
    }
}

/* What Delete forever came to: it is gone; or it opens again since it was listed, and is where it was, or in the Trash. */
public enum DeletedForever: Sendable, Equatable { case gone, opens, inTrash }

/*
 * More files came in through links than was told, so it wasn't deleted, and is where it was again. `item`: it as it is now, for the
 * next answer to be about; nil where that can't be told, or where it opens by now.
 */
public struct WaitsInside: Error {
    public let item: UnreadableItem?
    public let refusal: FilesWaiting
}

/* What a set-aside item's Try again came to. */
public enum TriedAgain: Sendable, Equatable {
    /* It opens, and has new keys. */
    case opened
    /* Nothing opens it, for certain. */
    case shut
    /* Something was out of reach, or isn't this app's to read. */
    case unsure
    /* Another key change is in the way. */
    case busy
    /* It opens, and its new keys take a newer version of the app. */
    case outdated
}

extension Vault {
    /*
     * Every look the walk is waiting for, and what follows from each. Whether they found a way through, so that the work is read
     * from its top again. In a write's turn, let go of while anything is asked, judged or rested for: the caller takes nothing it
     * knew of the drive's keys from before.
     */
    func takeLooks(_ look: inout WalkLook) async throws -> Bool {
        let (ws, root) = (look.workspaceId, look.rootId)
        while let ask = look.walk.ask() {
            if try await compareFirst(&look) { continue }
            let (rows, step): (LookRows, LookStep)
            do {
                let walk = look.walk
                (rows, step) = try await outsideWriteTurn { try await askLook(ask, for: walk, in: ws) }
            } catch where Self.cannotLook(error) {
                look.walk.refuse()
                break
            } catch DriveAPIError.server(429, _) {
                let rest = lookRest
                try await outsideWriteTurn { try await Task.sleep(for: rest) }
                continue
            }
            _ = try await familyTarget(ws)
            // The folders above as they are now, opened as a listing would: one in the Trash is listed by nothing, and what is in it
            // takes its key from it all the same.
            for row in parentsFirst(rows.above.map(\.node)).ordered { _ = try? open(row, replacing: true) }
            for name in step.names {
                guard let item = rows.items.first(where: { $0.node.id == name.id }),
                      let kept = item.names.first(where: { $0.metadataVersion == name.version && $0.keyEpoch == item.node.keyEpoch }) else { continue }
                look.walk.checked(id: name.id, prior: try await priorOfKept(item.node.named(kept), family: isFamilyWorkspace(ws)))
            }
            if !step.again.isEmpty { try await giveAgain(step.again, &look) }
            if !step.freeze.isEmpty {
                let results = try await setAside(step.freeze, of: root, in: ws)
                look.ownAside = look.ownAside || results.contains { $0.done && $0.id.lowercased() == root }
                opensNowhere(look.walk.setAside(results: results), in: ws)
            }
        }
        return look.walk.settle()
    }

    /* Another key for each of these, at a fresh epoch: they are no work, so asked for by themselves. */
    func giveAgain(_ ids: [String], _ look: inout WalkLook) async throws {
        let from = try await api.allocateEpochs(workspaceId: look.workspaceId, count: ids.count).from
        look.walk.givenAgain(ids: ids, from: UInt64(from))
        look.extra += try await api.rotationItems(workspaceId: look.workspaceId, nodeId: look.rootId, items: ids)
    }

    private func setAside(_ items: [ItemAt], of root: String, in ws: String) async throws -> [SetAsideResult] {
        try await api.freezeNodes(workspaceId: ws, nodeId: root, items: items).map { SetAsideResult(id: $0.id, done: $0.status == "ok", changeSeq: $0.changeSeq) }
    }

    /*
     * At the end of a walk that leaves something, where a folder above the change's own item is why: the item set aside as it is.
     * That folder opens for nobody, or only new keys of its own put it right, and those wait for this change to end. Only while the
     * item has its old key, so that nothing can have been sealed under a new one.
     */
    func setOwnItemAside(_ look: inout WalkLook) async throws -> Bool {
        guard look.walk.takeShutAbove() else { return false }
        let own = try await api.rotationItems(workspaceId: look.workspaceId, nodeId: look.rootId, items: [look.rootId]).first?.node
        guard let own, own.keyEpoch < look.targetEpoch else { return false }
        look.ownAside = try await setAside([ItemAt(id: own.id, changeSeq: UInt64(own.changeSeq ?? 0))], of: look.rootId, in: look.workspaceId).first?.done == true
        return look.ownAside
    }

    /* `updateFinishes` of a walk that has nothing more to do, its work read once more. Nothing is left of one another device finished meanwhile. */
    func updateFinishes(_ look: WalkLook) async throws -> Bool {
        guard !look.unsupported.isEmpty, look.walk.fromTheTop() == nil else { return false }
        var left: [LeftItem] = []
        var after: String?
        repeat {
            let page = try await api.rotationWork(workspaceId: look.workspaceId, nodeId: look.rootId, after: after)
            if page.done { return false }
            left += page.nodes.map { LeftItem(id: $0.node.id.lowercased(), parentId: $0.node.parentId?.lowercased(), changeSeq: $0.node.changeSeq ?? 0) }
            after = page.nextCursor == after ? nil : page.nextCursor
        } while after != nil
        return HushOSKit.updateFinishes(left, unsupported: look.unsupported)
    }

    /*
     * Nothing else is left to do in a family's change, and folders are still owed a key: each is looked at once more, and given
     * another if that can be done now, else set aside with the key it had before (the core's `last_try`). False when the server takes
     * neither: the walk stops, and the change stays open. Never said to open nowhere for it, so nothing offers to delete it.
     */
    func lastTry(_ look: inout WalkLook) async throws -> Bool {
        let last = look.walk.lastTry()
        if last.look {
            _ = try await takeLooks(&look)
            return true
        }
        guard !last.freeze.isEmpty else { return false }
        let results = try await api.freezeNodes(workspaceId: look.workspaceId, nodeId: look.rootId, items: last.freeze)
        func with(_ status: String) -> [String] { results.filter { $0.status == status }.map(\.id) }
        let root = look.rootId
        if with("ok").contains(where: { $0.lowercased() == root }) { look.ownAside = true }
        guard look.walk.setAsideLast(asked: last.freeze, done: with("ok"), stale: with("stale")) else { return false }
        if look.walk.wanted() { _ = try await takeLooks(&look) }
        return true
    }

    /* Not this account's to look at, a server without looks, or an answer the core refuses: the walk goes past what doesn't open. */
    private static func cannotLook(_ error: Error) -> Bool { error is NotServed || error is KeptUnjudged }

    /* The keys that open the own drive's envelopes, or none for a family folder's, which its ledger has. */
    private func lookKey(_ ws: String) async throws -> KeptWorkspaceKey? {
        if isFamilyWorkspace(ws) { return nil }
        let own = try await loadWorkspace()
        guard own.workspaceId.lowercased() == ws, workspace != nil, let held = workspaceKeyData() else { throw notCaughtUp() }
        return KeptWorkspaceKey(version: own.grant?.workspaceKeyVersion ?? own.root?.parentKeyEpoch ?? 1, key: held)
    }

    /* Judged away from this actor, as a page of what is kept is (`keptPage`). */
    private func askLook(_ ask: LookAsk, for walk: WalkLooks, in ws: String) async throws -> (LookRows, LookStep) {
        let key = try await lookKey(ws)
        let body = try await NotServed.asking { try await api.lookAt(workspaceId: ws, ask) }
        if let ended = sessionEnded() { throw ended }
        return try await Task.detached(priority: .userInitiated) { [areaLedger] in
            let rows = try Self.lookRows(body)
            let page = String(decoding: body, as: UTF8.self)
            return try Self.judging {
                (rows, try key.map { try walk.answered(workspaceKeys: [$0], page: page) } ?? areaLedger.lookAnswered(workspaceId: ws, looks: walk, page: page))
            }
        }.value
    }

    private static func lookRows(_ body: Data) throws -> LookRows {
        do { return try JSONDecoder().decode(LookRows.self, from: body) } catch { throw KeptUnjudged(reason: error) }
    }

    /* The judge's own refusal of a page, told from one that passes by itself. */
    private static func judging<T>(_ body: () throws -> T) throws -> T {
        do { return try body() } catch let refused as CoreError where FamilyWords.message(of: refused) == keptPageRefusal() {
            throw KeptUnjudged(reason: refused)
        }
    }

    // MARK: Set aside

    /* Items a look here found nothing opens, at the change number each had then. */
    private func opensNowhere(_ items: [ItemAt], in ws: String) {
        for item in items { shutHere[NodeRef(workspaceId: ws, nodeId: item.id)] = item.changeSeq }
    }

    /*
     * Whether this device found that nothing opens the item as it is now: only then may it be deleted forever from where it is said
     * not to open. A server's word is not enough.
     */
    func opensNowhere(_ node: NodeView) -> Bool { node.frozen == true && opensNowhere(node.ref, at: node.changeSeq) }

    private func opensNowhere(_ ref: NodeRef, at changeSeq: Int?) -> Bool { changeSeq.map { shutHere[ref] == UInt64($0) } ?? false }

    /* What one look at one item said: its row as the server has it, in the Trash too, and at which change number that was judged. */
    private struct LookedAtOne {
        let row: NodeView
        let changeSeq: UInt64
        let opens: Bool
        /* Nothing opens it, for certain. */
        let shut: Bool
    }

    /* One item set aside, looked at with everything kept for it. None when the server has it no more. */
    private func lookAtOne(_ item: NodeRef) async throws -> LookedAtOne? {
        let (ws, id) = (item.workspaceId.lowercased(), item.nodeId.lowercased())
        _ = try await familyTarget(ws)
        let key = try await lookKey(ws)
        let ask = LookAsk(items: [id], had: [])
        let body: Data
        do { body = try await api.lookAt(workspaceId: ws, ask) } catch DriveAPIError.server(429, _) {
            // Too many looks in a minute: a rest, and once more.
            try await Task.sleep(for: lookRest)
            body = try await api.lookAt(workspaceId: ws, ask)
        }
        if let ended = sessionEnded() { throw ended }
        let (row, verdict) = try await Task.detached(priority: .userInitiated) { [areaLedger] in
            let page = String(decoding: body, as: UTF8.self)
            let look = try Self.judging {
                try key.map { try judgeLook(workspaceId: ws, workspaceKeys: [$0], page: page, paths: LookPaths(), tries: nil) }
                    ?? areaLedger.judgeLook(workspaceId: ws, page: page)
            }
            return (try Self.lookRows(body).items.first?.node, look.looks().first)
        }.value
        guard let row, let verdict else { return nil }
        let (opens, shut) = switch verdict.answer {
        case .wait: (false, false)
        case .freeze(let sure): (false, sure)
        case .rekey: (true, false)
        }
        if shut { opensNowhere([ItemAt(id: verdict.id, changeSeq: verdict.changeSeq)], in: ws) }
        return LookedAtOne(row: row, changeSeq: verdict.changeSeq, opens: opens, shut: shut)
    }

    /*
     * Deleted forever, from where it is said not to open: only what a look here found nothing opens, as it was listed. Another device
     * may have given it a key that opens since, so it is looked at again in the Trash, and goes only as that look found it.
     * `waiting` and `allowed` as `purge(_:from:waiting:allowed:)`; refused for what came in since, `WaitsInside` is thrown.
     */
    public func deleteForever(_ item: UnreadableItem, waiting: [WaitingTold] = [], allowed: @escaping @Sendable () async -> Bool) async throws -> DeletedForever {
        func changed() -> DriveAPIError { .stale(Self.changedSinceOpened) }
        guard item.isAside, opensNowhere(item.id, at: item.changeSeq) else { throw changed() }
        // When this put it in the Trash; none where it was there already.
        var trashedAt: String?
        do { trashedAt = try await trash(item).trashedAt } catch where TrashBatch.failure(of: error) == .alreadyTrashed {}
        var inTrash = true
        // Changed as it goes, it is looked at once more.
        for _ in 0 ..< 2 {
            guard let now = try await lookAtOne(item.id) else { throw changed() }
            inTrash = now.row.trashedAt != nil
            if now.opens {
                guard let there = now.row.trashedAt else {
                    removedRows.remove(item.id)
                    unhideWrite(item.id)
                    return .opens
                }
                // Put in the Trash by someone else since: theirs to take out.
                guard there == trashedAt else { return .inTrash }
                do {
                    try await restore(item)
                    return .opens
                } catch {
                    return .inTrash
                }
            }
            guard now.shut else { break }
            let aside = ItemAt(id: item.id.nodeId, changeSeq: now.changeSeq)
            let answer: TrashBatch.Answer?
            do {
                answer = try await deletingForGood(in: item.id.workspaceId, allowed) {
                    let answer = try await api.purgeFrozen(workspaceId: item.id.workspaceId, frozen: aside, waiting: waiting)
                    if case .purged = answer { remove(item.id) }
                    return answer
                }
            } catch let refusal as FilesWaiting {
                throw try await waitsInside(item, refusal, putBack: now.row.trashedAt != nil && now.row.trashedAt == trashedAt)
            }
            switch answer {
            case .purged:
                shutHere[item.id] = nil
                return .gone
            // Put back by someone else as it went, or changed: another look says which.
            case .refused(_, "changed", _), .refused(_, "not-trashed", _): continue
            case .refused(_, _, let message): throw DriveAPIError.server(409, message)
            default: throw changed()
            }
        }
        throw inTrash ? DriveAPIError.stale("It’s in the Trash.") : changed()
    }

    /*
     * Refused for what waits inside. Put in the Trash for this alone, it is taken out again before they are asked again, and looked at
     * where it is then, or the next answer would be about a row that has changed.
     */
    private func waitsInside(_ item: UnreadableItem, _ refusal: FilesWaiting, putBack: Bool) async throws -> WaitsInside {
        func ends(_ error: any Error) -> Bool { endsSession(error) || ErrorWords.isCancellation(error) }
        if putBack {
            do { try await restore(item) } catch {
                if ends(error) { throw error }
                throw DriveAPIError.stale("It’s in the Trash.")
            }
        }
        var again: LookedAtOne?
        do { again = try await lookAtOne(item.id) } catch where !ends(error) {}
        return WaitsInside(item: again.flatMap { $0.shut ? UnreadableItem($0.row, opensNowhere: true) : nil }, refusal: refusal)
    }

    /*
     * Try again, for an item set aside: a look first, and new keys only if it opens now. `rekey` makes the own drive's key change with
     * the lists that follow it, as a stopped share's.
     */
    public func tryAgain(_ item: UnreadableItem, rekey: @Sendable (RekeyRoot) async -> KeyChange) async throws -> TriedAgain {
        let (ws, id) = (item.id.workspaceId.lowercased(), item.id.nodeId.lowercased())
        guard let now = try await lookAtOne(item.id) else { return .unsure }
        guard now.opens else { return now.shut ? .shut : .unsure }
        if isFamilyWorkspace(ws) {
            let rekeyed: FamilyRekey
            do { rekeyed = try await rekeyFamilyItem(id, in: ws, thawing: true) } catch let stopped as WalkStopped where stopped == .outdated { return .outdated }
            switch rekeyed {
            case .rekeyed(let totals): return totals.aside ? .unsure : .opened
            case .busy: return .busy
            case .left, .top: return .unsure
            }
        }
        _ = rotationsOwed.add(id, in: ws, quietly: true, thawing: true)
        switch await rekey(root(of: id, in: ws)) {
        case .done(let outcome): return outcome.aside ? .unsure : .opened
        case .nothing: return .opened
        case .stopped(RotationError.blocked, _, _): return .busy
        case .stopped(RotationError.outdated, _, _): return .outdated
        case .stopped(let error, _, _):
            if FamilySync.transient(error) { throw error }
            return .unsure
        }
    }
}
