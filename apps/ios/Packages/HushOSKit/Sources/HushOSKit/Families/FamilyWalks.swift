import Foundation
import HushOSCore

/*
 * Members' due work (docs/groups-mobile-plan.md iOS 4), as the web's walks.ts and runRotation's
 * family case and Android's FamilyWalks: a key change a manager's member-list change left in a
 * family folder is walked by any member whose device saw it re-key the top folder
 * (FamilyArea.ownReasonToWalk), node by node through the core's rotate_node, never the start route.
 *
 * - Parent first: a batch never holds a node beside its parent (`deferChildren`); the children go
 *   in a later round, once the parent's new key is the server's.
 * - Writes never take a walk's pending keys: the folder's key lock (FamilyLocks.keys) is held from a
 *   batch's first fresh key until each is committed or dropped, and a new node's key or a move's
 *   re-wrap in that folder waits for it.
 * - A parent the walk needs that this vault hasn't opened (a resume, another device's batch first)
 *   is opened by listing it, or through the folder's change feed from its start with no page cap,
 *   so one under a folder in the trash is found too.
 * - The ledger commits only what the server applied (ok or already) and drops the rest; a node it
 *   sent is read again from the server. A batch that fails drops its keys, and the next walk sends
 *   those nodes again under fresh ones.
 * - `checkStop` (an expiring background task) is asked between batches and feed pages, never while
 *   keys are pending.
 */

/* The walk a device has its own reason to run: its folder, and the run route 25 names there. */
public struct WalkTarget: Sendable, Equatable, Hashable {
    public let workspaceId: String
    public let rotationId: String?
    public let nodeId: String
    public let targetEpoch: UInt64
    /* The folder's change number when it was named; nil where the server gave none, and then nothing is remembered by it. */
    public var changeSeq: Int?

    /* The run's identity: its id, or its top folder and target when the server gave none. */
    public var key: String { "\(workspaceId.lowercased()):" + (rotationId ?? "\(nodeId.lowercased())@\(targetEpoch)") }
}

public enum WalkOutcome: Sendable, Equatable {
    /* To its end; what it did with the folder's shares and links (docs/family-sharing-design.md 3), nothing when there were none. */
    case walked(FamilyCarryTotals = FamilyCarryTotals())
    /* Route 25 no longer names the run: another device finished it, or it was stopped. */
    case endedElsewhere
}

/* Why a walk stopped short, in the web's words. */
public struct WalkStopped: Error, LocalizedError, Equatable, Sendable {
    public let message: String
    public var errorDescription: String? { message }

    public static let couldNotFinish = WalkStopped(message: "The rotation could not finish. Try again.")
    public static let couldNotSign = WalkStopped(message: "The rotation could not sign what it sealed. Try again.")
    public static let shared = WalkStopped(message: "An item in this family folder has a share or link this device couldn’t check, so its keys weren’t changed. End it in Shared outside the family, then the key change finishes.")
    public static let notCarried = WalkStopped(message: "One item in this folder can’t take the new keys. A manager can move it to Trash and delete it forever, then the key change finishes.")
    /*
     * Everything else has its new keys: what is left the server takes only from a newer version of the app. Not walked again by itself
     * until that runs, or something in the folder changed (`leftForUpdate`).
     */
    public static let outdated = WalkStopped(message: "Some keys haven’t changed yet. \(AppUpdate.toFinish)")
    /*
     * Everything got its new keys but items with a share or link, which wait for the folder's list of shares to be written
     * again (the web's RotationWaitsError): no failure, and nothing of it ended. `listWaitsHere`: this device can write it,
     * but someone else's writes kept coming first.
     */
    public static let listWaits = WalkStopped(message: FamilySharingWords.listWaits)
    public static let listWaitsHere = WalkStopped(message: FamilySharingWords.listWaitsHere)
    /* Whether this is no failure but a wait for the folder's list: tried again in two minutes, no attempt counted. */
    public var waiting: Bool { self == .listWaits || self == .listWaitsHere }
}

/*
 * A lock per family folder for the whole process, waited for without holding a thread: the app's
 * screens, the background task and the upload queue share it. `holding` runs its body on the
 * caller's actor.
 */
public final class FolderLocks: Sendable {
    private actor State {
        var held: Set<String> = []
        var waiting: [String: [CheckedContinuation<Void, Never>]] = [:]

        func acquire(_ key: String) async {
            guard held.contains(key) else {
                held.insert(key)
                return
            }
            await withCheckedContinuation { waiting[key, default: []].append($0) }
        }

        func release(_ key: String) {
            if var queue = waiting[key], !queue.isEmpty {
                // Handed on: the next in line holds it now.
                let next = queue.removeFirst()
                waiting[key] = queue.isEmpty ? nil : queue
                next.resume()
            } else {
                held.remove(key)
            }
        }

        func isFree(_ key: String) -> Bool { !held.contains(key) }
    }

    private let state = State()

    public init() {}

    func holding<T>(_ workspaceId: String, isolation: isolated (any Actor)? = #isolation, _ body: () async throws -> T) async rethrows -> T {
        let key = workspaceId.lowercased()
        await state.acquire(key)
        do {
            let value = try await body()
            await state.release(key)
            return value
        } catch {
            await state.release(key)
            throw error
        }
    }

    /* Whether nobody holds the folder's lock (tests: a stopped walk leaves none held). */
    public func isFree(_ workspaceId: String) async -> Bool { await state.isFree(workspaceId.lowercased()) }
}

public enum FamilyLocks {
    /* One walk per folder in the process: a second caller waits, then finds the run finished. */
    public static let walks = FolderLocks()
    /* A folder's keys while a walk's batch holds fresh ones pending (see the top of this file). */
    public static let keys = FolderLocks()
}

extension FamilySync {
    /*
     * Walks `target` to its end, unless route 25 no longer names it (another device finished it).
     * `progress`: the nodes this walk re-keyed so far. `byItself`: nobody asked for this one, so one left for an update is left,
     * with nothing asked of the server (`leftForUpdate`). Throws why it stopped short.
     */
    public func walk(_ groupId: String, _ target: WalkTarget, byItself: Bool = false, progress: @escaping @Sendable (Int) -> Void = { _ in },
                     checkStop: @escaping @Sendable () throws -> Void = {}) async throws -> WalkOutcome {
        try await walk(groupId, target, byItself: byItself, endUnvouched: false, progress: progress, checkStop: checkStop)
    }

    /*
     * A walk a member list change has to finish before it lands (a removal, a kept call the server answered `rotating`): where
     * it ends waiting for the folder's list of shares, walked again ending what the list can't vouch for.
     */
    func walkToFinish(_ groupId: String, _ target: WalkTarget) async throws -> WalkOutcome {
        do {
            return try await walk(groupId, target)
        } catch let stopped as WalkStopped where stopped.waiting {
            return try await walk(groupId, target, endUnvouched: true)
        }
    }

    private func walk(_ groupId: String, _ target: WalkTarget, byItself: Bool = false, endUnvouched: Bool, progress: @escaping @Sendable (Int) -> Void = { _ in },
                      checkStop: @escaping @Sendable () throws -> Void = {}) async throws -> WalkOutcome {
        // However far it got, the folder's keys moved: a pass's folder listing from before it is asked for again.
        defer { landings &+= 1 }
        return try await FamilyLocks.walks.holding(target.workspaceId) {
            try checkStop()
            if byItself, leftForUpdate(target) { throw WalkStopped.outdated }
            guard Self.stillRunning(try await api.spaces(), groupId: groupId, target: target) else { return .endedElsewhere }
            do {
                return .walked(try await vault.walkFamilyFolder(target, endUnvouched: endUnvouched, progress: progress, checkStop: checkStop))
            } catch DriveAPIError.notFound(let words) {
                // "No rotation is running here": finished meanwhile, unless route 25 still names it.
                if !Self.stillRunning(try await api.spaces(), groupId: groupId, target: target) { return .endedElsewhere }
                throw DriveAPIError.notFound(words)
            } catch let stopped as WalkStopped where stopped == .outdated {
                leave(target)
                throw stopped
            }
        }
    }

    /* Whether only a newer version of the app finishes `target`: a walk here ended so, and nothing in the folder changed since. */
    func leftForUpdate(_ target: WalkTarget) -> Bool { target.changeSeq != nil && outdatedWalks[target.key] == target.changeSeq }

    func leave(_ target: WalkTarget) { outdatedWalks[target.key] = target.changeSeq }

    /* Whether route 25 still names the run in the family's folder. */
    static func stillRunning(_ spaces: [SpaceList.Entry], groupId: String, target: WalkTarget) -> Bool {
        let areas = spaces.filter { $0.space.kind == "group" && $0.space.groupId?.lowercased() == groupId.lowercased() }.flatMap(\.areas)
        guard let area = areas.first(where: { $0.workspaceId.lowercased() == target.workspaceId.lowercased() }), let rotation = area.rotation else {
            return false
        }
        if let id = target.rotationId { return rotation.id == id }
        return rotation.nodeId.lowercased() == target.nodeId.lowercased() && rotation.targetEpoch == target.targetEpoch
    }

    /*
     * Whether a failure is no answer: it says nothing of what was asked (`DriveAPIError.saysNothing`), from either the
     * groups or the drive routes, and is worth trying again by itself. Anything else is an answer and waits for a change. The
     * one classifier for "no verdict": nothing a family sync, join, walk or Files read meets here cleans anything up or
     * closes what is open. (`unanswered`, nothing back at all, is only its first half.)
     */
    public static func transient(_ error: Error) -> Bool {
        if unanswered(error) { return true }
        if let error = error as? GroupsAPIError { return DriveAPIError.saysNothing(error.status, code: error.code) }
        // Without its code this one counts as an answer: a drive route where a page in between must not is asked `certain` or `worded`.
        if case DriveAPIError.server(let status, _) = error { return DriveAPIError.saysNothing(status, code: "") }
        return false
    }
}

extension Vault {
    /*
     * One walk of `target`'s run to its end, as a write into the family folder (its entry decision is
     * the final gate's): under the ledger's keys only, the folder's write rules checked at every
     * batch, every batch through DriveAPI's final gate. `endUnvouched`: `standingCarry`'s.
     */
    @discardableResult
    func walkFamilyFolder(_ target: WalkTarget, endUnvouched: Bool = false, progress: @Sendable (Int) -> Void, checkStop: @Sendable () throws -> Void) async throws -> FamilyCarryTotals {
        try await writing {
            let workspaceId = target.workspaceId.lowercased()
            let rootId = target.nodeId
            let epoch = target.targetEpoch
            guard try await familyTarget(workspaceId) else { throw FamilyFailure(message: FamilyWords.couldntCheckKeys) }
            let seed = try await identityKeys().signingSeed
            // The run's top at the target, through the ledger, with the folders above it and nothing beside it: a folder by its
            // listing, a file (an item whose share ended, re-keyed on its own) through its folder's, or, one the listing
            // refuses, found through the folder's change feed.
            if let held = item(NodeRef(workspaceId: workspaceId, nodeId: rootId)), !held.isFolder, let parent = held.node.parentId {
                try await openWalkParent(parent, in: workspaceId, checkStop: checkStop)
            } else {
                do {
                    try await openFolderChain(rootId, in: workspaceId)
                } catch {
                    if case DriveAPIError.notAuthenticated = error { throw error }
                    if FamilySync.transient(error) { throw error }
                    // One whose own row or name doesn't open here is re-keyed with what its former keys open: the folders above it,
                    // opened with the parents of the work's nodes, are all it needs. Stopping at it would leave the change running,
                    // and no other of the folder's could begin.
                    if !Damage.explains(error) { try await openWalkParent(rootId, in: workspaceId, checkStop: checkStop) }
                }
            }
            var cursor = WorkCursor()
            var done = 0
            var shared = false
            var notCarried = false
            // Items with a share or link that wait for the folder's list to be written again, and whether by this device.
            var waits: Bool?
            // Those items in this pass over the work, and what is below them: none is tried until the list stands, so none also
            // counts as an item that can't take the new keys (one below a waiting folder would, moved there at the new epoch).
            var waiting: Set<String> = []
            var totals = FamilyCarryTotals()
            // Every batch is judged by this device's mark as it stands now, never by what the walk's own reads move it to: the
            // same list read a second time would no longer be one after versions this device never saw, and what its gap
            // ended (a departed person's share put back on a fork) would be carried.
            let startMark = try sharesMarks.read(workspaceId)
            var carry: WalkCarry?
            var listReplaced = false
            var spares = KeptSpares()
            var look = WalkLook(in: workspaceId, of: rootId, to: epoch)
            while true {
                try checkStop()
                // Asked for by the last batch, for what it couldn't open: read in no turn, with none of its keys pending.
                try await outsideWriteTurn { try await spares.load(self, in: workspaceId, root: rootId) }
                // Let go of meanwhile (a refusal, a fork, a removal): stops here, never under keys it no longer holds.
                _ = try await familyTarget(workspaceId)
                // The work from its start again: whether the list stands is asked again.
                if cursor.after == nil { waiting = [] }
                // Folders given a key again go by themselves, the one above first: until the server has it, whatever is further down
                // is listed through a folder that opens for nobody. And before the work is asked for: such a folder
                // has its key before the change may end.
                let giving = deferChildren(look.extra)
                let work = giving.isEmpty
                    ? try await api.rotationWork(workspaceId: workspaceId, nodeId: rootId, after: cursor.after ?? look.walk.fromTheTop())
                    : RotationWork(rotation: RotationView(nodeId: rootId, targetEpoch: epoch), nodes: giving, nextCursor: nil, done: false)
                if work.done { break }
                guard work.rotation.targetEpoch == epoch else { throw WalkStopped.couldNotFinish }
                if work.nodes.isEmpty {
                    if cursor.after == nil, look.walk.fromTheTop() != nil {
                        guard try await lastTry(&look) else { throw Self.stuck(shared: shared, notCarried: notCarried, waits: waits) }
                        cursor = WorkCursor()
                        continue
                    }
                    if !cursor.next(applied: 0, of: work) {
                        guard try await setOwnItemAside(&look) else { throw try await stopped(look, shared: shared, notCarried: notCarried, waits: waits) }
                        cursor = WorkCursor()
                    }
                    continue
                }
                guard work.nodes.allSatisfy({ $0.node.workspaceId.lowercased() == workspaceId }) else {
                    throw DriveAPIError.server(502, "HushOS answered with nodes of another drive.")
                }
                // What is below an item that waits, on this page or one before it, waits with it.
                func waitBelow() {
                    for entry in work.nodes where entry.node.parentId.map({ waiting.contains($0.lowercased()) }) ?? false { waiting.insert(entry.node.id.lowercased()) }
                }
                waitBelow()
                // Each parent the batch is wrapped under, at the target, before any of its children is re-keyed.
                let inWork = Set(work.nodes.map { $0.node.id.lowercased() })
                for parent in Set(work.nodes.compactMap { $0.node.parentId?.lowercased() }).sorted()
                    where !inWork.contains(parent) && !waiting.contains(parent) && areaLedger.nodeKey(workspaceId: workspaceId, nodeId: parent).map({ $0.epoch < epoch }) ?? true {
                    let served = try await openWalkParent(parent, in: workspaceId, checkStop: checkStop)
                    // Its folder is what doesn't open, though this phone may still hold the key it had before. The top's own folder has its old key all along.
                    let held = areaLedger.nodeKey(workspaceId: workspaceId, nodeId: parent)?.epoch
                    let below = work.nodes.contains { $0.node.parentId?.lowercased() == parent && $0.node.id.lowercased() != rootId.lowercased() }
                    // It opens, and the server hasn't taken its new key: what is in it waits with it.
                    if below, held != nil, let served, served < epoch {
                        waiting.insert(parent)
                        waitBelow()
                        continue
                    }
                    if below, held.map({ $0 < epoch }) ?? true { look.owes(parent) } else if held == nil { look.shut(parent) }
                }
                var candidates = work.nodes.filter { $0.shares.isEmpty && $0.links.isEmpty }
                if candidates.count < work.nodes.count {
                    // Read for every batch, once its nodes are in hand, the first included: a share or link these nodes show was
                    // listed before them, so it is judged by a list that names it, never ended as not listed by an older read.
                    // And held to the newest list this device has seen since (`standingCarry`).
                    var held: Bool?
                    do {
                        (carry, held) = try await standingCarry(workspaceId, judgedBy: startMark, endUnvouched: endUnvouched)
                    } catch {
                        // No answer, or the session ended: the walk stops and is tried again, never said as shares it couldn't check.
                        // An older list than this device has seen stops it here too, and ends nothing.
                        if endsSession(error) || FamilySync.transient(error) || FamilyListRefusal.isOlder(error) { throw error }
                        carry = nil
                    }
                    if let held {
                        // The list waits to be written again: the items with a share or link wait with it, the rest go on.
                        carry = nil
                        waits = held
                        waiting.formUnion(work.nodes.filter { !$0.shares.isEmpty || !$0.links.isEmpty }.map { $0.node.id.lowercased() })
                        waitBelow()
                    } else if carry != nil {
                        candidates = work.nodes
                        waits = nil
                    } else {
                        // The list couldn't be read at all: those nodes wait, said as shared, never re-keyed unjudged.
                        shared = true
                    }
                }
                let sending = deferChildren(candidates.filter { !waiting.contains($0.node.id.lowercased()) })
                let walker = try await identityKeys()
                // Files' past keys go with them: who may close one there, as this device knows them by now.
                if sending.contains(where: { $0.past != nil }) {
                    try await outsideWriteTurn { try await sayWhoClosesKeys(in: workspaceId, walker: walker) }
                    _ = try await familyTarget(workspaceId)
                }
                var judged = false
                let kept = try await FamilyLocks.keys.holding(workspaceId) {
                    try await sendBatch(sending, rootId: rootId, epoch: epoch, workspaceId: workspaceId, seed: seed, walker: walker, carry: carry?.carry,
                                        totals: &totals, judged: &judged, notCarried: &notCarried, shared: &shared, spares: &spares, look: &look)
                }
                // A batch the server took that the carry judged: this device's mark moves on, and a list that didn't read is
                // written again, empty, at the version served (its shares ended with the old key); its mark kept once that lands.
                if judged, let carry, !carry.unvouched {
                    if carry.carry.unreadable() {
                        if !listReplaced {
                            listReplaced = true
                            try await replaceUnreadableList(workspaceId, carry: carry, writer: try await listedKeys(workspaceId))
                        }
                    } else if let mark = carry.carry.mark() {
                        try await keepMark(workspaceId, mark)
                    }
                }
                done += kept.count
                progress(done)
                if !giving.isEmpty {
                    // They are no work, so nothing else would come back to one the server didn't take: kept while what is kept for it
                    // is still to be read, and otherwise looked at again.
                    let refused = giving.filter { !kept.contains($0.node.id.lowercased()) }
                    let waiting = spares.wanted ? Set(refused.map(\.node.id)) : []
                    let ids = Set(giving.map(\.node.id)).subtracting(waiting)
                    look.extra.removeAll { ids.contains($0.node.id) }
                    look.walk.notGiven(ids: refused.filter { ids.contains($0.node.id) }.map(\.node.id))
                }
                // What didn't open is looked at with everything kept for it. A way through, and the work is read again from its top.
                if look.walk.wanted(), try await takeLooks(&look) {
                    cursor = WorkCursor()
                    (shared, notCarried) = (false, false)
                    continue
                }
                if !giving.isEmpty { continue }
                // What is kept is still to be read: the work starts over with it, and this page isn't counted as one nothing came of.
                if spares.wanted {
                    cursor = WorkCursor()
                    (shared, notCarried) = (false, false)
                    continue
                }
                if !cursor.next(applied: kept.count, of: work) {
                    guard try await setOwnItemAside(&look) else { throw try await stopped(look, shared: shared, notCarried: notCarried, waits: waits) }
                    cursor = WorkCursor()
                }
            }
            totals.aside = look.ownAside
            return totals
        }
    }

    /* A walk's carry, and the list document as served (its version, for writing an unreadable list again over it). */
    struct WalkCarry {
        let carry: FamilyCarry
        let served: FamilyDocumentServed?
        let json: String?
        let rosters: [String]
        /* It ends what the folder's list can't vouch for (`endUnvouched`): the list is left as it is, and no mark moves by it. */
        var unvouched = false
    }

    /*
     * What this walk carries the folder's shares and links by: its `family-shares` list opened under the folder's key
     * (the key change re-sealed it; "" when it doesn't open, which the core reads as unreadable), the member lists its
     * records name, and the mark it is judged by (the walk's at its start). A list that doesn't read carries nothing and is
     * no refusal; the mark the carry moves to is kept only after a batch the server took (`carry.mark()`).
     */
    func familyCarry(_ workspaceId: String, judgedBy mark: FamilySharesMark?) async throws -> WalkCarry {
        // With the number it was opened under, which its envelope is sealed to (nil with no document): what tells a list
        // written later out of turn from an older copy, and a stored document from none.
        let document = try await api.document(workspaceId: workspaceId, kind: FamilySharingWords.documentKind)
        var json: String?
        var served: FamilyDocumentServed?
        if let document {
            let envelope = (try? base64urlDecode(value: document.envelope)) ?? Data()
            let version = try document.listVersion
            served = FamilyDocumentServed(version: version, envelope: envelope)
            json = (try? areaLedger.openDocument(workspaceId: workspaceId, kind: FamilySharingWords.documentKind, version: version, envelope: envelope)) ?? ""
        }
        let rosters = try await servedRosters(of: workspaceId)
        return WalkCarry(carry: try areaLedger.familyCarry(workspaceId: workspaceId, document: json, documentVersion: served?.version, rosters: rosters, mark: mark),
                         served: served, json: json, rosters: rosters)
    }

    /*
     * The walk's carry (`familyCarry`), its list held to the newest mark this device has seen since the walk began. One
     * written out of turn is written again where this person manages the family (`repairList`), and read again, at most
     * FamilySharesList.repairs times. Until a list that follows is stored, the items with a share or link wait (nil and
     * whether this device's repairs kept losing), since a share sealed again by a list nobody else has could be missing from
     * the next one. One older than the mark is thrown, nothing ended, unless the mark is from before it kept the document's
     * number, and so can't tell an older copy from a list written out of turn: then they wait for a manager's device. A list
     * that doesn't read is the carry's to answer: it ends what it can't judge.
     *
     * A list the newest mark takes is judged by the starting one without the rows no list there could have: a repair let go
     * of them, and they would refuse every list it writes.
     *
     * `endUnvouched` (a walk a removal has to finish first): neither waits nor stops. What the list can't vouch for ends,
     * judged as by a list that doesn't read, and the list is left as it is.
     */
    func standingCarry(_ workspaceId: String, judgedBy start: FamilySharesMark?, endUnvouched: Bool = false) async throws -> (carry: WalkCarry?, waits: Bool?) {
        var here = false
        var repaired = 0
        while true {
            let owed = sharesPending.of(workspaceId).ends
            var carry = try await familyCarry(workspaceId, judgedBy: start)
            if carry.carry.unreadable() { return (carry, nil) }
            let newest = try sharesMarks.read(workspaceId)
            if let start, case let reached = FamilySharesMarks.inReach(start, at: carry.served?.version), reached != start {
                carry = WalkCarry(carry: try areaLedger.familyCarry(workspaceId: workspaceId, document: carry.json, documentVersion: carry.served?.version,
                                                                    rosters: carry.rosters, mark: reached),
                                  served: carry.served, json: carry.json, rosters: carry.rosters)
            }
            do {
                _ = try areaLedger.familySharesCheck(workspaceId: workspaceId, document: carry.json, documentVersion: carry.served?.version,
                                                     rosters: carry.rosters, mark: newest)
                return (carry, nil)
            } catch where endUnvouched && (FamilyListRefusal.isRepairable(error) || FamilyListRefusal.isOlder(error)) {
                let ending = try areaLedger.familyCarry(workspaceId: workspaceId, document: "", documentVersion: carry.served?.version, rosters: carry.rosters, mark: newest)
                return (WalkCarry(carry: ending, served: carry.served, json: "", rosters: carry.rosters, unvouched: true), nil)
            } catch where FamilyListRefusal.isRepairable(error) {
                let read = FamilySharesRead(version: Int(carry.served?.version ?? 0), json: carry.json, number: carry.served?.version, owed: owed)
                guard repaired < FamilySharesList.repairs else { return (nil, here) }
                do {
                    guard let leftOff = try await repairList(workspaceId, read: read) else { return (nil, here) }
                    await tellEnding(workspaceId, leftOff)
                } catch where Self.keyChangeMet(error) {
                    // This device's to finish, once the family is checked again.
                    return (nil, true)
                }
                repaired += 1
                here = true
            } catch where FamilyListRefusal.isOlder(error) && newest != nil && newest?.documentVersion == nil {
                return (nil, false)
            }
        }
    }

    /* The folder's unreadable list written again, empty and signed here, over the version served; its mark kept once that lands. */
    func replaceUnreadableList(_ workspaceId: String, carry: WalkCarry, writer: IdentityKeys) async throws {
        // Over the newest list this device has seen, not the one the walk began from: a version at or below it would be refused
        // as an older list from then on, here too.
        let newest = try areaLedger.familyCarry(workspaceId: workspaceId, document: carry.json, documentVersion: carry.served?.version, rosters: carry.rosters,
                                                mark: try sharesMarks.read(workspaceId))
        guard let signed = try areaLedger.familySharesReplace(workspaceId: workspaceId, carry: newest, served: carry.served, writer: writer) else { return }
        do {
            try await writeList(workspaceId, base: Int(carry.served?.version ?? 0), json: signed.document)
        } catch is FamilySharesStale {
            // Another device wrote the list meanwhile: theirs stands.
            return
        }
        try await keepMark(workspaceId, signed.mark)
    }

    private static let notCarriedWords = "This item was added under a key the key change replaces"

    static func stuck(shared: Bool, notCarried: Bool, waits: Bool? = nil) -> WalkStopped {
        if let waits, !shared, !notCarried { return waits ? .listWaitsHere : .listWaits }
        if shared { return .shared }
        if notCarried { return .notCarried }
        return .couldNotFinish
    }

    /* Why a walk with nothing more to do stopped. The wait for the folder's list first: once that stands, more of the work may go. */
    private func stopped(_ look: WalkLook, shared: Bool, notCarried: Bool, waits: Bool?) async throws -> WalkStopped {
        let why = Self.stuck(shared: shared, notCarried: notCarried, waits: waits)
        if why.waiting { return why }
        return try await updateFinishes(look) ? .outdated : why
    }

    /*
     * One batch, under the folder's key lock: fresh keys made pending by the core, the batch sent,
     * then each committed if the server applied it and dropped if not, whatever happened in between.
     * The ids the server kept (ok or already).
     */
    private func sendBatch(_ sending: [RotationWorkNode], rootId: String, epoch: UInt64, workspaceId: String, seed: Data,
                           walker: IdentityKeys, carry: FamilyCarry?, totals: inout FamilyCarryTotals, judged: inout Bool,
                           notCarried: inout Bool, shared: inout Bool, spares: inout KeptSpares, look: inout WalkLook) async throws -> Set<String> {
        var made: [String] = []
        var kept: Set<String> = []
        var sent = false
        var carried: [String: CarriedNode] = [:]
        defer {
            let landed = made.filter { kept.contains($0.lowercased()) }
            _ = areaLedger.rotateCommit(workspaceId: workspaceId, nodeIds: landed)
            _ = areaLedger.rotateDrop(workspaceId: workspaceId, nodeIds: made.filter { !kept.contains($0.lowercased()) })
            // What was sent is read again from the server, through the ledger at the key it applied.
            if sent { forgetRows(made, in: workspaceId) }
        }
        var batch: [[String: Any]] = []
        /* Those of it that something of what a member's batch replaced goes back of. */
        var goingBack: [ItemAt] = []
        // Those a past key of which couldn't be opened here, or the key of an earlier version found.
        var missing: Set<String> = []
        for entry in sending {
            // Sealed in a format this app doesn't read: it waits, never sealed again as if it were this one.
            if (try? entry.node.checkEnvelopeSuite()) == nil { continue }
            let id = entry.node.id
            let bare = entry.shares.isEmpty && entry.links.isEmpty
            // Wrapped under its folder's key as this device holds it: at the target, or above it for a folder given a key again, or
            // made while the change ran; the top's under its own folder's, which may have had new keys since.
            let folder = entry.node.parentId.flatMap { areaLedger.nodeKey(workspaceId: workspaceId, nodeId: $0)?.epoch }
            let under = max(id.lowercased() == rootId.lowercased() ? entry.node.parentKeyEpoch : epoch, folder ?? 0)
            let looked = look.parts(of: entry.node)
            let again = look.walk.again(id: id)
            // A past no honest server sends: the file waits, never sealed again without it.
            let history = try? entry.past?.history(unnamed: entry.unnamed)
            if history == nil, entry.past != nil { continue }
            let node = {
                var node = Self.rotating(entry, under: under, workspaceId: workspaceId)
                node.parts = looked?.parts
                node.history = history
                if let at = node.changeSeq, !look.walk.putsBack(id: id, changeSeq: at) { node.changeSeq = nil }
                if let again { node.takeAgain(again, entry) }
                return node
            }()
            // Only shares and links whose record verifies and is on the folder's list are sealed again; the rest end.
            let judge = bare ? nil : carry
            let judgeable = bare || judge != nil
            var refused: CoreError?
            // Opened, and only by a key its folder once had: whoever had that could have put it there.
            var plantable = false
            func drop() { _ = areaLedger.rotateDrop(workspaceId: workspaceId, nodeIds: [id]) }
            /* Its keys made, opened by itself or with `kept` too; nil when it didn't open. */
            func rotate(_ kept: KeptKeys?) throws -> CarriedNode? {
                do {
                    return try Self.kept(node) { node in
                        if let kept {
                            return try areaLedger.rotateNodeWithKept(workspaceId: workspaceId, node: node, targetEpoch: epoch, walker: walker, carry: judge, kept: kept)
                        }
                        if let judge { return try areaLedger.rotateNodeCarrying(workspaceId: workspaceId, node: node, targetEpoch: epoch, walker: walker, carry: judge) }
                        let plain = try areaLedger.rotateNode(workspaceId: workspaceId, node: node, targetEpoch: epoch, signingSeed: seed)
                        return CarriedNode(node: plain, carried: [], ended: [], fromRemoved: 0)
                    } again: { drop() }
                } catch let error as CoreError {
                    if FamilyWords.message(of: error).hasPrefix(Self.notCarriedWords) { plantable = true }
                    refused = error
                    return nil
                }
            }
            // One looked at goes by what the look found, with the keys it read.
            var best = judgeable ? looked?.keys : nil
            var rotated = best == nil ? nil : try rotate(best)
            if rotated == nil {
                (best, refused) = (nil, nil)
                rotated = try rotate(nil)
                // It doesn't open: looked at with everything kept for it, after this batch.
                if rotated == nil, case .Sealed? = refused, look.failed(entry.node) { continue }
            }
            // Neither the item nor a link of it is broken before every key it and its folder have had was tried: the server ends a link
            // for good that is sent as one that can't be sealed again. Shares that couldn't be judged say nothing of what opens it.
            // As a past key of a file, and the key of an earlier version of it.
            if rotated.map({ $0.node.unopened > 0 }) ?? judgeable {
                guard let pages = rotated == nil ? spares.around(entry.node) : spares.of(entry.node) else {
                    if rotated != nil { drop() }
                    continue
                }
                var fewest = rotated?.node.unopened
                for page in pages {
                    if rotated != nil { drop() }
                    rotated = try rotate(page)
                    guard let left = rotated?.node.unopened else { continue }
                    if fewest.map({ left < $0 }) ?? true { (best, fewest) = (page, left) }
                    if left == 0 { break }
                }
                if let fewest, fewest > 0 {
                    if rotated != nil { drop() }
                    // Opened by one of the drive's pages, a link of it still shut: its own page before that is taken for the end of it.
                    if spares.of(entry.node) == nil { continue }
                    // None opened all of it: the one that left the least, made again.
                    rotated = try rotate(best)
                }
            }
            guard let rotated else {
                if plantable { notCarried = true }
                let message = refused.map(FamilyWords.message(of:)) ?? ""
                // Its shares couldn't be judged (the folder's list older than this device has seen, or unchecked): it waits, said as shared.
                if message.hasPrefix("This item has shares or links") || message.hasPrefix("This item has a share or link") || judge != nil { shared = true }
                continue
            }
            made.append(id)
            if judge != nil { carried[id.lowercased()] = rotated }
            if !rotated.node.rewrap, let metadata = rotated.node.metadata, !metadata.carried, metadata.signature == nil, metadata.rekey == nil { throw WalkStopped.couldNotSign }
            if let at = node.changeSeq, rotated.node.metadataFromReplaced != nil || rotated.node.pastFromReplaced || rotated.node.versions.contains(where: \.fromReplaced) {
                goingBack.append(ItemAt(id: id, changeSeq: at))
            }
            if let ring = rotated.node.ring, !pastKeysWhole(ring: ring) { missing.insert(id.lowercased()) }
            batch.append(Self.wire(entry, rotated.node, under: under, again: node.againAt))
        }
        guard !batch.isEmpty else { return [] }
        // The folder's write rules as they stand now, right before the send (DriveAPI's final gate checks again).
        _ = try await familyTarget(workspaceId)
        sent = true
        // Sent in parts by size, in order; what one part applied is kept (and committed above) even if a later part fails.
        var refused = Set<String>()
        for part in try rotationParts(workspaceId: workspaceId, nodes: batch, limit: rotationPartBytes) {
            let results = try await api.rotateNodes(workspaceId: workspaceId, nodeId: rootId, nodes: part)
            // One that something was to go back of is sent again without that first.
            let heard = results.filter { result in !goingBack.contains { $0.id.lowercased() == result.id.lowercased() } }
            look.answered(heard, of: sending, missing: missing)
            kept.formUnion(results.filter { $0.status == "ok" || $0.status == "already" }.map { $0.id.lowercased() })
            refused.formUnion(results.map { $0.id.lowercased() }.filter { !kept.contains($0) })
        }
        // One that was to go back goes on without: sent so again, it would be refused again.
        _ = look.walk.backRefused(items: goingBack.filter { refused.contains($0.id.lowercased()) })
        look.walk.landed(ids: Array(kept))
        for (id, outcome) in carried where kept.contains(id) {
            totals.add(outcome)
            judged = true
        }
        return kept
    }

    /*
     * A node sealed again with what its carry really keeps. A link the core couldn't seal again ends with the old key, yet its
     * maker, if they left the family, is in the carry's count of kept ones by people gone (`fromRemoved`, a number alone):
     * the node is sealed once more without those links (`again` first lets go of the key just made), so that count and
     * `carried` are of what stays. The links are still named to the server as unsealable.
     */
    static func kept(_ node: RotatingNode, rotate: (RotatingNode) throws -> CarriedNode, again: () -> Void) throws -> CarriedNode {
        let first = try rotate(node)
        guard !first.node.unsealableLinks.isEmpty else { return first }
        let gone = Set(first.node.unsealableLinks)
        var rest = node
        rest.links.removeAll { gone.contains($0.id) }
        rest.linkIds.removeAll { gone.contains($0) }
        again()
        var outcome = try rotate(rest)
        outcome.node.unsealableLinks += first.node.unsealableLinks
        outcome.node.unopenedLinks += first.node.unopenedLinks
        return outcome
    }

    /* Rows a walk sent: read again from the server, so nothing answers from the key before. */
    private func forgetRows(_ ids: [String], in workspaceId: String) {
        for id in ids {
            let ref = NodeRef(workspaceId: workspaceId, nodeId: id)
            opened[ref] = nil
            nodeKeys[ref] = nil
            ledgerOpened.remove(ref)
        }
    }

    /*
     * A parent the walk needs at the target that this vault hasn't opened (a resume, or another
     * device's batch landed first): listed, or, when a listing refuses it (in or under the trash),
     * found with every folder above it through the folder's change feed, read from its start with no
     * page cap, and opened from the top down. A row that won't open leaves its children to wait.
     */
    @discardableResult
    func openWalkParent(_ parentId: String, in workspaceId: String, checkStop: @Sendable () throws -> Void) async throws -> UInt64? {
        do {
            try await openFolderChain(parentId, in: workspaceId)
            return areaLedger.nodeKey(workspaceId: workspaceId, nodeId: parentId)?.epoch
        } catch {
            if case DriveAPIError.notAuthenticated = error { throw error }
            if FamilySync.transient(error) { throw error }
        }
        var rows: [String: NodeView] = [:]
        func line() -> [NodeView]? {
            var out: [NodeView] = []
            var id = parentId.lowercased()
            while out.count <= rows.count {
                guard let row = rows[id] else { return nil }
                out.append(row)
                guard let up = row.parentId?.lowercased(), up != workspaceId.lowercased() else { break }
                // A folder whose own parent the ledger holds at the epoch it was wrapped under: the line opens from there.
                if areaLedger.nodeKey(workspaceId: workspaceId, nodeId: up)?.epoch == row.parentKeyEpoch { break }
                id = up
            }
            return out.reversed()
        }
        var cursor = 0
        while true {
            try checkStop()
            let page: ChangeFeed
            do {
                page = try await api.changes(workspaceId: workspaceId, since: cursor)
            } catch {
                if case DriveAPIError.notAuthenticated = error { throw error }
                if FamilySync.transient(error) { throw error }
                return nil
            }
            for change in page.changes {
                if let node = change.node, node.workspaceId.lowercased() == workspaceId.lowercased() { rows[node.id.lowercased()] = node }
            }
            if line() != nil || !page.hasMore || page.nextCursor <= cursor { break }
            cursor = page.nextCursor
        }
        for row in line() ?? [] { _ = try? open(row, replacing: true) }
        return rows[parentId.lowercased()]?.keyEpoch
    }

    /* A work node as the core re-keys it (RotatingNode), wrapped under its folder's key at the epoch `under`. */
    static func rotating(_ entry: RotationWorkNode, under: UInt64, workspaceId: String) -> RotatingNode {
        let node = entry.node
        return RotatingNode(
            nodeId: node.id, parentId: node.parentId ?? workspaceId, parentKeyEpoch: under,
            keyEpoch: node.keyEpoch, wrappedParentKeyEpoch: node.parentKeyEpoch,
            keyEnvelope: (try? base64urlDecode(value: node.keyEnvelope)) ?? Data(), kind: node.isFolder ? .folder : .file,
            metadataVersion: node.metadataVersion, metadataEnvelope: (try? base64urlDecode(value: node.metadataEnvelope)) ?? Data(),
            metadataSigner: node.metadataSigner?.id, metadataSignature: FamilySync.signature(node.metadataSignature),
            metadataRekey: FamilySync.rekey(node.metadataRekey),
            versions: entry.versions.map(\.rotating),
            shareIds: entry.shares.map(\.id), linkIds: entry.links.map(\.id),
            shares: entry.shares.compactMap { share in
                guard let key = try? base64urlDecode(value: share.grantee.encryptionPublicKey) else { return nil }
                return RotatingShare(id: share.id, granteeUserId: share.granteeUserId, granteePublicKey: key,
                                     granteeKemPublicKey: share.grantee.kemPublicKey.flatMap { try? base64urlDecode(value: $0) },
                                     granteeKeyVersion: share.grantee.keyVersion, record: share.record?.signed)
            },
            links: entry.links.map { link in
                RotatingLink(id: link.id, hasPassword: link.hasPassword, secretEnvelope: link.secretEnvelope.flatMap { try? base64urlDecode(value: $0) },
                             // One no version can be is another derivation (the link ends), never none, which reads as the current one.
                             kdfVersion: link.kdfVersion.map { UInt32(exactly: $0) ?? .max }, record: link.record?.signed)
            },
            metadataUnopened: node.metadataUnopened == true,
            // By which the core knows the row it was to put something back of.
            changeSeq: node.changeSeq.flatMap { UInt64(exactly: $0) }
        )
    }

    /* One element of a batch's `nodes`, as runRotation's family case sends it. */
    static func wire(_ entry: RotationWorkNode, _ rotated: RotatedNode, under: UInt64, again: UInt64? = nil) -> [String: Any] {
        let node = entry.node
        var out: [String: Any] = ["id": node.id, "changeSeq": node.changeSeq ?? 0, "parentKeyEpoch": under,
                                  "keyEnvelope": base64urlEncode(bytes: rotated.keyEnvelope)]
        func rekey(_ value: RekeyOut?) -> Any {
            value.map { ["originKeyEnvelope": base64urlEncode(bytes: $0.originKeyEnvelope), "signature": base64urlEncode(bytes: $0.signature)] } ?? NSNull()
        }
        guard !rotated.rewrap, let metadata = rotated.metadata else {
            out["rotated"] = NSNull()
            return out
        }
        var sealed: [String: Any] = [
            // What nothing opens goes along as it is: the server keeps it, with its writer's signature.
            "metadataEnvelope": metadata.carried ? NSNull() : base64urlEncode(bytes: metadata.envelope),
            "metadataSignature": metadata.signature.map { base64urlEncode(bytes: $0) } ?? NSNull(),
            "metadataRekey": rekey(metadata.rekey),
            "versions": rotated.versions.map { version -> [String: Any] in
                var out: [String: Any] = ["id": version.versionId, "contentKeyEnvelope": version.record.carried ? NSNull() : base64urlEncode(bytes: version.record.envelope),
                                          "signature": version.record.signature.map { base64urlEncode(bytes: $0) } ?? NSNull(),
                                          "rekey": rekey(version.record.rekey)]
                if version.record.dropOrigin { out["dropOrigin"] = true }
                if version.fromReplaced { out["fromReplaced"] = true }
                return out
            },
            // What the walk carried (a family folder's verified, listed shares and links); the rest end with the old key.
            // With the walker's re-seal of the old key, which the server keeps where the walker isn't the share's granter.
            "shares": rotated.shares.map { share -> [String: Any] in
                var out: [String: Any] = ["id": share.id, "shareEnvelope": base64urlEncode(bytes: share.shareEnvelope)]
                if let prev = share.prevShareEnvelope { out["prevShareEnvelope"] = base64urlEncode(bytes: prev) }
                return out
            },
            "links": rotated.links.map { ["id": $0.id, "linkEnvelope": base64urlEncode(bytes: $0.linkEnvelope), "secretEnvelope": base64urlEncode(bytes: $0.secretEnvelope)] },
            "unsealableLinks": rotated.unsealableLinks,
        ]
        if metadata.dropOrigin { sealed["metadataDropOrigin"] = true }
        if let kept = rotated.metadataFromKept { sealed["metadataFromKept"] = kept }
        if let replaced = rotated.metadataFromReplaced { sealed["metadataFromReplaced"] = replaced }
        if rotated.hold { sealed["hold"] = true }
        if let again { sealed["againAt"] = again }
        if let before = rotated.prevKeyEnvelope { sealed["prevKeyEnvelope"] = base64urlEncode(bytes: before) }
        if let ring = rotated.ring { sealed["ring"] = ring.wire }
        out["rotated"] = sealed
        return out
    }
}

extension RotatingNode {
    /* Given a key again, as this change gave it a dead one: from the envelope it had before that, or as it is where a kept key opens it. */
    mutating func takeAgain(_ again: AgainAt, _ entry: RotationWorkNode) {
        againAt = again.epoch
        history?.fromBefore = again.before
        guard again.before, let envelope = entry.node.prevKeyEnvelope, let epoch = entry.node.prevKeyEpoch, let under = entry.node.prevParentKeyEpoch else { return }
        (keyEnvelope, keyEpoch, wrappedParentKeyEpoch) = ((try? base64urlDecode(value: envelope)) ?? Data(), epoch, under)
        nameBefore = entry.nameBefore.map { name in
            ReplacedName(metadataVersion: name.metadataVersion, envelope: (try? base64urlDecode(value: name.metadataEnvelope)) ?? Data(), signer: name.metadataSigner?.id,
                         signature: FamilySync.signature(name.metadataSignature), rekey: FamilySync.rekey(name.metadataRekey))
        }
    }
}
