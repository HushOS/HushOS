import Foundation
import HushOSCore

/*
 * Keep on this phone, for family folders (docs/folder-capabilities.md, note 1): what each family
 * folder's own feed says of what is kept from it, and the background queue's decisions for a file
 * coming down (`FamilyKeeps`), so the app keeps only the URLSession wiring. A family's file comes
 * down only through its family: accepted in this process, opened by its ledger, never through this
 * account's own path or a share's. No answer, a refusal or a key change on its way decides nothing:
 * the copy here stays, the one on its way waits.
 *
 * What may delete a kept copy, in one place each: the wipe after the server's not-member
 * (FamilySync.wipe), and an answer about the thing itself while the family's latest check ended
 * accepted (`FamilySync.lastCheckAccepted`, asked by `followKept` and by the check that found a folder
 * gone). A row that didn't open, or one a refill left out, is no answer.
 */

/* Where something kept from a family folder stands, by the folder's feed. */
enum KeptStanding {
    /* Live, with the folders above it, nearest first. */
    case live(Opened, above: [String])
    /* The server's own answer for that folder: in its Trash (or in a folder that is), or deleted for good. */
    case gone
    /* The feed doesn't name it: asked about by itself. */
    case unnamed
    /* Not read yet, or not opened here: no verdict. */
    case unknown
}

extension Vault {
    /* A family folder's feed pulled to its head, its index kept for search and Recent too (Vault+FamilyIndex). */
    func pullFamily(_ workspaceId: String) async throws { _ = try await pullArea(workspaceId.lowercased()) }

    func familyPulled(_ workspaceId: String) -> Bool { areaIndexes[workspaceId.lowercased()]?.pulled == true }

    func keptStanding(_ ref: NodeRef) -> KeptStanding {
        guard let index = areaIndexes[ref.workspaceId], index.pulled else { return .unknown }
        var item: Opened?
        var above: [String] = []
        var cursor = ref.nodeId
        for _ in 0 ..< 256 {
            let at = NodeRef(workspaceId: ref.workspaceId, nodeId: cursor)
            // Its newest row didn't open here (a key change on its way): whatever the one held says, nothing vouches for it.
            if waits(index, at.workspaceId, at.nodeId) { return .unknown }
            // A refill that left it out names no deletion: the thing itself is asked about, a folder above it decides nothing.
            if removedRows.contains(at) { return !omittedRows.contains(at) ? .gone : item == nil ? .unnamed : .unknown }
            // One the feed has under a folder that isn't here, or is gone, was never opened: it isn't left out.
            guard let row = trustedRow(at) else { return item == nil && index.feed.place(id: at.nodeId) == nil ? .unnamed : .unknown }
            if row.node.trashedAt != nil { return .gone }
            let found = item ?? row
            item = found
            guard let parent = row.node.parentId, parent.lowercased() != ref.workspaceId else { return .live(found, above: above) }
            above.append(parent)
            cursor = parent.lowercased()
        }
        return .unknown
    }

    /*
     * The same, one the feed doesn't name asked about by itself: only the server's own 404 for it is gone, given again once the
     * family folder itself was served after it (one refused as a whole answers 404 for everything in it).
     */
    func settledStanding(_ ref: NodeRef, isFolder: Bool) async throws -> KeptStanding {
        guard case .unnamed = keptStanding(ref) else { return keptStanding(ref) }
        do {
            try await surely(inFamily: ref.workspaceId) {
                if try await answersGone(ref, isFolder: isFolder) { throw DriveAPIError.itemGone }
            }
        } catch where DiskSaver<Vault>.gone(error) { return .gone }
        return .unknown
    }

    /* How many live items in this family folder, at any depth, don't open here: what keeping it leaves out. */
    public func familyUnreadable(under folder: NodeRef) -> Int {
        guard let index = areaIndexes[folder.workspaceId] else { return 0 }
        func isInside(_ row: NodeView) -> Bool {
            var above = row.parentId?.lowercased()
            for _ in 0 ..< 256 {
                guard let id = above else { return false }
                if id == folder.nodeId { return true }
                above = index.feed.place(id: id)?.parent?.lowercased()
            }
            return false
        }
        return unopened(folder.workspaceId).filter { row in
            guard isInside(row) else { return false }
            // Only its own row: one that waits for a key change is on its way.
            do { _ = try open(row); return false } catch { return Damage.explains(error) }
        }.count
    }

    /* A file of a kept folder, or one kept on its own, whose current version is to come down. */
    public struct KeptFetch: Sendable {
        public let item: Opened
        public let folder: Offline.KeptFolder?
    }

    /* What a look at a family folder found: what is to come down, and whether anything kept changed here. */
    public struct KeptLook: Sendable {
        public var fetch: [KeptFetch] = []
        public var changed = false
        /* Kept files whose card isn't known to say their name as it is. */
        var cards: [KeptCard] = []
    }

    /*
     * What is kept from a family folder brought in line with its feed, as My files' is with its own:
     * trashed, deleted or moved out of its kept folder goes; renamed is renamed; added or replaced is
     * handed back to come down. Nothing is decided over a feed that didn't answer, a row that didn't
     * open, or unless the family's latest check ended accepted: `stands`, asked after the last wait, and
     * told when the server answered 404 for something by itself, which is also what someone removed from
     * the family is answered.
     */
    func followKept(_ workspaceId: String, of groupId: String, stands: @Sendable (_ asked: Bool) async -> Bool) async -> KeptLook {
        let (workspace, group) = (workspaceId.lowercased(), groupId.lowercased())
        func ref(_ id: String) -> NodeRef { NodeRef(workspaceId: workspace, nodeId: id) }
        guard let token = areaIndexes[workspace]?.token, familyAreaGroup[workspace] == group else { return KeptLook() }
        let mine = { (entry: Offline.Entry) in entry.groupId == group && entry.workspaceId?.lowercased() == workspace }
        let mineToo = { (folder: Offline.KeptFolder) in folder.groupId == group && folder.workspaceId.lowercased() == workspace }
        // Asked about first, once each a session unless the server didn't answer: everything below runs without a wait.
        var gone: Set<NodeRef> = []
        for (at, isFolder) in Offline.keptFolders().filter(mineToo).map({ (ref($0.id), true) }) + Offline.entries().filter(mine).map({ (ref($0.id), false) })
            where !keptAsked.contains(at) {
            guard case .unnamed = keptStanding(at) else { continue }
            guard let standing = try? await settledStanding(at, isFolder: isFolder) else { continue }
            if case .gone = standing { gone.insert(at) } else { keptAsked.insert(at) }
        }
        guard await stands(!gone.isEmpty), areaIndexes[workspace]?.token == token else { return KeptLook() }
        func standing(_ id: String) -> KeptStanding { gone.contains(ref(id)) ? .gone : keptStanding(ref(id)) }

        return copySession.whileOpen { () -> KeptLook in
            Offline.changing { () -> KeptLook in
                var look = KeptLook()
                var live: [String: Offline.KeptFolder] = [:]
                for folder in Offline.keptFolders().filter(mineToo) {
                    switch standing(folder.id) {
                    case .gone:
                        Offline.forget(folder: folder)
                        look.changed = true
                    case .live(let row, _):
                        if row.name != folder.name {
                            Offline.rename(folder, to: row.name)
                            look.changed = true
                        }
                        live[folder.id.lowercased()] = Offline.keptFolder(folder.keptID) ?? folder
                    case .unnamed, .unknown: break
                    }
                }
                var here: Set<String> = []
                for entry in Offline.entries().filter(mine) {
                    switch standing(entry.id) {
                    case .gone:
                        Offline.forget(entry)
                        look.changed = true
                    case .live(let row, let above):
                        let folder = entry.folderId.flatMap { live[$0.lowercased()] }
                        // Out of the folder it was kept with: that folder no longer holds it, and another kept one takes it up below.
                        if let folder, !above.contains(where: { $0.lowercased() == folder.id.lowercased() }) {
                            Offline.forget(entry)
                            look.changed = true
                            continue
                        }
                        here.insert(entry.id.lowercased())
                        if entry.versionId == row.node.currentVersion?.id, Offline.isHere(entry) {
                            if entry.name != row.name {
                                Offline.rename(entry, to: row)
                                look.changed = true
                            }
                            if entry.sealed == true, let place = KeptPlace(entry), cardsRenewed[place] != row.node.metadataVersion {
                                look.cards.append(KeptCard(place: place, item: row))
                            }
                        } else if row.node.currentVersion != nil, Offline.isKeepDue(entry.keptID) {
                            look.fetch.append(KeptFetch(item: row, folder: folder))
                        }
                    case .unnamed, .unknown: here.insert(entry.id.lowercased())
                    }
                }
                guard !live.isEmpty else { return look }
                for id in areaIndexes[workspace]?.ids ?? [] where !here.contains(id) {
                    guard case .live(let row, let above) = keptStanding(ref(id)), !row.isFolder, row.node.currentVersion != nil,
                          let folder = above.lazy.compactMap({ live[$0.lowercased()] }).first, Offline.isKeepDue(Offline.KeptID(row, family: group)) else { continue }
                    look.fetch.append(KeptFetch(item: row, folder: folder))
                }
                // One that couldn't be kept and isn't in its folder any more has nothing left to say.
                for folder in live.values {
                    for failure in Offline.keepFailures(in: folder.keptID) {
                        guard case .live(_, let above) = keptStanding(ref(failure.fileId)), above.contains(where: { $0.lowercased() == folder.id.lowercased() }) else {
                            if case .unknown = keptStanding(ref(failure.fileId)) { continue }
                            Offline.clearKeepFailure(failure.keptID)
                            continue
                        }
                    }
                }
                return look
            } ?? KeptLook()
        } ?? KeptLook()
    }

    /*
     * What was kept from a family, or from one of its folders, and is being removed goes: the removals
     * noted for this session's account, now or by an earlier run. What couldn't go stays noted.
     */
    public func finishKeptRemovals() {
        let gone = Offline.finishRemovals(for: session)
        evictedRows.formUnion(gone)
        ArchiveSessions.closeRemoved()
    }

    /*
     * A finished keep of a family's file, put together in its own folder under the family's (a removal takes it there whenever
     * it was stopped) and only then recorded (`Offline.rememberFamily`). Where the file is is asked again after it was put
     * there, with no wait between that and the record: one no longer in the folder it was to come with is for nobody.
     */
    func assembleFamilyKeep(_ plan: KeepPlan, _ ref: NodeRef, family groupId: String, folder: String?, mark: String, from directory: URL) async throws {
        func standing() throws -> Opened {
            guard case .live(let item, let above) = keptStanding(ref) else { throw FamilyWriteError.notOpen }
            if let folder, !above.contains(where: { $0.lowercased() == folder.lowercased() }) { throw Offline.KeepEnded() }
            guard item.node.currentVersion?.id == plan.versionId else { throw changed(plan) }
            return item
        }
        let item = try standing()
        let gate = copyGate(familyWorkspace: item.node.workspaceId), session = self.session
        let at = Offline.KeptID(item, family: groupId)
        guard let place = KeptPlace(item, family: groupId) else { throw Offline.KeepEnded() }
        let content = try openVersion(item).content
        let key = try await keepable()
        if !Offline.hasSealed(place) {
            let check: @Sendable () throws -> Void = { try Offline.stillKept(at, mark: mark, for: session) }
            try gate.perform(check)
            try await Self.putSealed(item, content, at: place, key, userId: session.userId, gate: gate, fetched: directory, check: check)
        }
        do {
            let now = try standing()
            try gate.perform { try Offline.rememberFamily(now, family: groupId, folder: folder, mark: mark, for: session) }
        } catch let error where !(error is Offline.KeepLater) {
            // For nobody after all: what was just put there, on no list, goes.
            Offline.dropUnfinished(at)
            throw error
        }
    }
}

extension FamilySync {
    /* The family's name as route 2 or a caller last gave it. */
    func name(_ groupId: String) -> String? { families[groupId] }

    /*
     * What is kept from a family brought up to date from its folders' feeds (`Vault.followKept`), only
     * while the family's latest check ended accepted. `pulling`: the feeds asked first (a folder just chosen), else
     * as the family's index last read them.
     */
    public func followKept(_ groupId: String, pulling: Bool = false) async -> Vault.KeptLook {
        var look = Vault.KeptLook()
        // A removal that couldn't have the lock, or the disk, when it was noted.
        await vault.finishKeptRemovals()
        guard lastCheckAccepted(groupId) else { return look }
        let workspaces = Offline.workspaces(ofFamily: groupId)
        guard !workspaces.isEmpty else { return look }
        Offline.note(family: groupId, name: families[groupId], for: vault.session)
        for workspace in workspaces.sorted() {
            if pulling {
                guard (try? await vault.pullFamily(workspace)) != nil, lastCheckAccepted(groupId) else { continue }
            }
            let found = await vault.followKept(workspace, of: groupId) { asked in await self.mayDecide(groupId, asked: asked) }
            look.fetch += found.fetch
            look.changed = look.changed || found.changed
            await vault.renewCards(found.cards)
        }
        return look
    }

    /* `asked`: something was answered 404 by itself, so the family is checked again first. */
    private func mayDecide(_ groupId: String, asked: Bool) async -> Bool {
        if asked {
            guard let summary = summaries[groupId] else { return false }
            _ = await sync(summary)
        }
        return lastCheckAccepted(groupId)
    }
}

/* A family folder's file on its way to this phone, as the background queue keeps it. */
public struct FamilyKeep: Codable, Sendable, Equatable {
    public let family: FamilyUpload.Family
    public let nodeId: String
    /* The kept folder it comes with. */
    public let folder: String?
    /* `Offline.mark` as the keep was asked for: moved by a removal, and the copy is for nobody. */
    public let mark: String
    public var plan: KeepPlan?

    public var keptID: Offline.KeptID { Offline.KeptID(id: nodeId, workspaceId: family.workspaceId, family: family.groupId) }
    /* Nothing let go of the family or the folder since it was asked for. */
    var stands: Bool { Offline.mark(family: family.groupId, workspace: family.workspaceId) == mark }

    public init(family: FamilyUpload.Family, nodeId: String, folder: String?, mark: String, plan: KeepPlan? = nil) {
        self.family = family
        self.nodeId = nodeId
        self.folder = folder
        self.mark = mark
        self.plan = plan
    }
}

public enum FamilyKeepStep: Sendable {
    /* Planned, or given a fresh address: its chunks are to be fetched. */
    case fetch(KeepPlan)
    case landed
    /* No answer, a busy server, a family that can't be checked now, a key change on its way: nothing changed, asked again. */
    case wait(Error)
    /* The family or the folder went since it was asked for: its queue row and chunks go, and nothing is said. */
    case ended
    /* Anything else, the file being gone included. */
    case failed(Error)
    /* The session ended under it (Vault.close): its queue row stays as it was, for the same person's next session. */
    case left
}

public struct FamilyKeeps: Sendable {
    let vault: Vault
    let families: FamilySync

    public init(vault: Vault, families: FamilySync) {
        self.vault = vault
        self.families = families
    }

    /* The chunk ranges and an address, or a fresh address for one already planned. */
    public func plan(_ keep: FamilyKeep) async -> FamilyKeepStep {
        await step(keep) { item in
            guard var plan = keep.plan else { return .fetch(try await vault.keepPlan(item)) }
            plan.url = try await vault.api.versionURL(plan.versionId, workspaceId: keep.family.workspaceId).url
            return .fetch(plan)
        }
    }

    /* Every chunk is here: decrypted, moved into place and recorded, from the stored record in any process. */
    public func finish(_ keep: FamilyKeep, from directory: URL) async -> FamilyKeepStep {
        guard let plan = keep.plan else { return .failed(DriveAPIError.notFound("This file isn’t there any more.")) }
        return await step(keep) { item in
            try await vault.assembleFamilyKeep(plan, item.ref, family: keep.family.groupId, folder: keep.folder, mark: keep.mark, from: directory)
            return .landed
        }
    }

    /* `body` with the file as its family's folder has it now, once the family is accepted in this process. */
    private func step(_ keep: FamilyKeep, _ body: (Opened) async throws -> FamilyKeepStep) async -> FamilyKeepStep {
        let (group, workspace) = (keep.family.groupId, keep.family.workspaceId)
        guard !vault.isOver else { return .left }
        guard keep.stands else { return .ended }
        do {
            try await families.ensureOpen(group)
            guard await families.familyAreas()[workspace.lowercased()]?.lowercased() == group.lowercased() else { throw FamilyWriteError.notOpen }
            // A background launch has nothing of the folder: its feed says where the file is now.
            if await !vault.familyPulled(workspace) {
                // Not found is the folder's (or this account's place in the family), which a check settles: never this file's.
                do { try await vault.pullFamily(workspace) } catch DriveAPIError.notFound { throw FamilyWriteError.notOpen }
            }
            Offline.note(family: group, name: await families.name(group), for: vault.session, keep: keep)
            switch try await vault.settledStanding(NodeRef(workspaceId: workspace, nodeId: keep.nodeId), isFolder: false) {
            case .live(let item, _): return try await body(item)
            case .gone: return vault.isOver ? .left : .failed(DriveAPIError.notFound("This file isn’t there any more."))
            case .unnamed, .unknown: return .wait(FamilyWriteError.notOpen)
            }
        } catch where vault.isOver {
            return .left
        } catch is Offline.KeepEnded {
            return .ended
        } catch {
            return Self.waits(error) ? .wait(error) : .failed(error)
        }
    }

    /* Nothing said about the file itself: the network, a busy server, or the family as it stands now. Only a wipe ends a family's keeps. */
    static func waits(_ error: Error) -> Bool {
        if Resumable.retryable(error) || FamilySync.transient(error) || ErrorWords.isCancellation(error) { return true }
        if KeyChangeWait.meets(error, waited: true) || FamilyFilesError.keyChanging(error) { return true }
        if case DriveAPIError.notAuthenticated = error { return true }
        if let core = error as? CoreError { return FamilyWords.message(of: core) == FamilyWords.noChain }
        return error is Offline.KeepLater || error is FamilyFailure || error is FamilyWriteError || error is GroupsAPIError
            || error is GuardError || error is FamilyRecords.RecordsError
    }
}
