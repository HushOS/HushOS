import HushOSKit
import SwiftUI

/*
 * Families on the phone (docs/groups-mobile-plan.md, iOS 1 and 2): a row per family in Settings
 * (the web's Families list and sidebar row), the family's page with its folders and members, and
 * each family folder as the same Files list: new folders, uploads, renames, moves and copies
 * within it, and the trash, while this device may write there (the web's areaWrite), and nothing
 * that shares, links, reports or keeps. Every family is checked on this phone first
 * (FamilySync); a member list shown differently is the hard warning and nothing of the family
 * opens. The words are the web's.
 */

extension DriveStore {
    /* The session an operation begins in (SessionGate): taken once at its outermost entry and passed down. */
    func beginSession() -> Session? { sessionGate.begin() }

    /* Whether an operation's session is still the current one: checked at every step after a suspension. */
    func current(_ session: Session) -> Bool { sessionGate.current(session) }

    /*
     * Work of `session` (or of the session now, for an operation of one step), through its gate,
     * against that session's own vault: nil when it ended or changed before the work started or
     * answered (dropped, its failure and any 401 too), the failure thrown otherwise.
     */
    func inSession<T: Sendable>(_ session: Session?, _ work: @escaping @Sendable (Vault) async throws -> T) async throws -> T? {
        guard let session = session ?? beginSession(), let result = await sessionGate.run(session, work) else { return nil }
        return try result.get()
    }

    /* A family request of `session` (`inSession`), against that session's family sync: nil, as dropped, when its vault has none (replaced). */
    func inFamily<T: Sendable>(_ session: Session?, _ work: @escaping @Sendable (FamilySync) async throws -> T) async throws -> T? {
        try await inSession(session) { vault -> T? in
            guard let families = FamilySync.shared(for: vault) else { return nil }
            return try await work(families)
        } ?? nil
    }

    /*
     * A family request from a screen whose outcome is the session's, not the screen's: `land` (adopt
     * what a sync found, clear, end the queue, show a join) runs as the session's own work whether
     * or not the screen is still open (SessionGate.publish), under the session's rules and each
     * family's order. The answer reaches the screen only while it waits: a closed sheet says, closes
     * and opens nothing.
     */
    func inFamilyLanding<T: Sendable>(_ session: Session?, _ work: @escaping @Sendable (FamilySync) async throws -> T,
                                      land: @escaping @MainActor @Sendable (Result<T, Error>) async -> Void) async throws -> T? {
        guard let session = session ?? beginSession() else { return nil }
        let result = await sessionGate.publish(session, { vault -> T? in
            guard let families = FamilySync.shared(for: vault) else { return nil }
            return try await work(families)
        }, land: { result in
            switch result {
            case .success(let value?): await land(.success(value))
            case .success(nil): break
            case .failure(let error): await land(.failure(error))
            }
        })
        return try result?.get() ?? nil
    }

    /*
     * What a join's step found, for the session: in, its state published and its family's folders
     * listed again; already a member, the family checked from here. Waiting and a fork are the join
     * screen's own to show.
     */
    func landJoin(_ groupId: String, _ outcome: JoinOutcome, revision: UInt64?) async {
        switch outcome {
        case .joined(let state):
            await joined(groupId, state, revision: revision)
        case .member:
            if let summary = (try? await inFamily(nil, { try await $0.list() }))?.first(where: { $0.id == groupId }) {
                await refreshFamily(summary, fromJoin: true)
            }
        case .waiting, .fork:
            break
        }
    }

    /*
     * The session ended or is replaced (the same account signed in again, a sign-out, a deletion):
     * everything drawn of its families goes, and what it still has out is cancelled and dropped.
     * Which folders are family folders stays (`familyRoots`, `familyAreaGroups`, `familyFolders`):
     * never read under a personal key, whatever the new session finds.
     */
    func resetFamilies() {
        // Nothing of the ended session's sync reaches the screens or the scheduler again.
        listenedFamilies?.detach()
        if let listenedFamilies { Here.shared.detach(listenedFamilies) }
        listenedFamilies = nil
        sessionGate.reset()
        // What was coming in through links, and what was said of it.
        takingIn.forget()
        runAgreed = RunAgreed()
        // A manager's lists, dialogs and notices are the ended session's.
        waitingToJoin = [:]
        familyInvitations = [:]
        waitingRows = [:]
        inviting = nil
        creatingFolder = nil
        turningDown = nil
        cancellingInvitation = nil
        managedErrors = [:]
        manageChange = nil
        manageNotices.clear()
        managedLoads.reset()
        // A role change of the ended session neither keeps the menus disabled nor asks anything of the next one.
        roleAsk = nil
        removing = nil
        lettingIn = nil
        letInOpening = nil
        familyStopKeys = [:]
        standInsOffered = false
        roleChanges.reset()
        for groupId in familyStates.keys { familyGenerations.published(groupId) }
        familyRevisions = FamilyRevisions()
        familyList = nil
        familiesServed = nil
        familiesSyncedAt = nil
        familyListing = nil
        familyAsked = [:]
        familyStates = [:]
        familyGrants = [:]
        familyVersions.reset()
        familyShown = [:]
        // Each family folder's tag list is the ended session's family's, and so is the family's Trash.
        tagLists.dropFamilies()
        trashes = trashes.filter { $0.key == .mine }
        familyDetails = [:]
        familyPlans = [:]
        familyNames = [:]
        // The family folders' rows in search and Recent were the ended session's index: the new vault indexes them again.
        dropFamilyIndexed(Set(familyIndexed.values.map { $0.node.workspaceId.lowercased() }))
        familySyncing = FamilyChecks()
        familySyncTurn.over()
        familyListAsked = nil
        familyListLastAsked = nil
        familyListTurn.over()
        dueRunning = []
        accountsChanged = [:]
        lettingBackIn = false
        dueSaid = []
        familyBook.reset()
        familyCheckedAt = [:]
        familyToOpen = nil
        for (id, problem) in folderProblems {
            if case .family = problem { folderProblems[id] = nil } else if problem == .removed { folderProblems[id] = nil }
        }
        for groupId in familyRefreshed.keys { familyRefreshed[groupId, default: 0] += 1 }
    }

    /* A family folder's item: decided by every family folder this session learned of, never by the last sync's answer. */
    func isFamily(_ item: Opened) -> Bool { familyAreaGroups[item.node.workspaceId.lowercased()] != nil }

    func family(of item: Opened) -> GroupSummary? {
        guard let groupId = familyAreaGroups[item.node.workspaceId.lowercased()] else { return nil }
        return familyList?.first { $0.id == groupId }
    }

    /* Whether a folder on screen is in a family folder: its own row, or a family folder's top. */
    func isFamilyFolder(_ id: String) -> Bool {
        if familyRoots[id.lowercased()] != nil || familyFolders[id.lowercased()] != nil { return true }
        if let item = known(id) { return isFamily(item) }
        return false
    }

    /*
     * Whether this device may write in the family folder an item or folder is in (the web's
     * `writable`: its family accepted here, the folder's keys checked at its latest version and its
     * top folder opened). The vault asks the ledger again on every write; this only decides what
     * the screens offer.
     */
    func familyWritable(workspace: String) -> Bool { familyWritableArea(workspace: workspace) != nil }

    /* The area as the family's accepted check left it, when writable: never the view kept for reading after a check got no answer. */
    func familyWritableArea(workspace: String) -> FamilyArea? {
        familyAreaGroups[workspace.lowercased()].flatMap { familyStates[$0]?.writableArea(workspace) }
    }

    /* The folder's write verdict from the family's accepted check; nil without one, or where the folder didn't open. */
    func familyWrite(workspace: String) -> AreaWrite? { familyArea(workspace: workspace).flatMap { $0.openable ? $0.write : nil } }

    /* The family folder as its family's last check has it: nil without an accepted one. */
    func familyArea(workspace: String) -> FamilyArea? {
        guard let group = familyAreaGroups[workspace.lowercased()], case .accepted(let view)? = familyStates[group] else { return nil }
        return view.areas.first { $0.workspaceId.lowercased() == workspace.lowercased() }
    }

    /*
     * Whether the folder's family stands by the sync's own last check, which a save goes by: what the screens show may be older (no
     * screen shows the check a save asked for while it waited out a key change).
     */
    func familyStands(workspace: String) -> Bool {
        _ = familyStandings
        return familyAreaGroups[workspace.lowercased()].map { listenedFamilies?.lastCheckAccepted($0) == true } ?? false
    }

    func familyWritable(_ item: Opened) -> Bool { familyWritable(workspace: item.node.workspaceId) }

    /*
     * Whether the family's sharing setting lets this account share from its folder `workspace`, by the family's
     * accepted check only (never the view kept for reading while a check gets no answer).
     */
    func familyMayShare(workspace: String) -> Bool {
        guard let groupId = familyAreaGroups[workspace.lowercased()], case .accepted(let view)? = familyStates[groupId] else { return false }
        return view.mayShare
    }

    /*
     * Who can open a family item (FamilyWhoCanOpen): the family, then everyone outside it the item's grants and the
     * folders' above it reach. Incomplete, never the family alone, when any of that can't be loaded. Nil for anything else.
     */
    func familyWhoCanOpen(_ item: Opened) async -> FamilyWhoCanOpen.Answer? { await familyReach(item)?.answer }

    /* The same as it was read, whoever was found named even where the rest couldn't be. */
    func familyReach(_ item: Opened) async -> FamilyWhoCanOpen.Reach? {
        guard isFamily(item) else { return nil }
        let workspace = item.node.workspaceId
        return await vault.familyReach(item, family: family(of: item)?.name ?? familyName(of: item) ?? "your family") { id in
            await self.known(id, in: workspace)
        }
    }

    /* A family folder's grants read again (after a family check, a share or an end); kept as they were when the read fails. */
    func loadFamilyGrants(_ workspaceId: String) async {
        guard let grants = try? await inSession(nil, { try await $0.api.workspaceGrants(workspaceId) }),
              let groupId = familyAreaGroups[workspaceId.lowercased()], familyShown[groupId] != nil else { return }
        familyGrants[workspaceId.lowercased()] = grants
    }

    /* The name of the family an item's folder belongs to; nil for anything not in a family folder. */
    func familyName(of item: Opened) -> String? {
        guard let groupId = familyAreaGroups[item.node.workspaceId.lowercased()] else { return nil }
        return familyList?.first { $0.id == groupId }?.name ?? "your family"
    }

    /* The family's member list as accepted, for the family a folder `workspace` belongs to; nil while unchecked. */
    func familyView(workspace: String) -> FamilyView? {
        guard let groupId = familyAreaGroups[workspace.lowercased()], case .accepted(let view)? = familyStates[groupId] else { return nil }
        return view
    }

    /*
     * Whether a manager may rename this family folder now: the family accepted by its latest sync (never the read-only
     * page shown while a sync gets no answer) and the folder writable here.
     */
    func mayRenameFolder(_ groupId: String, workspace: String) -> Bool {
        guard manages(groupId), case .accepted(let view)? = familyStates[groupId] else { return false }
        return view.areas.contains { $0.workspaceId.lowercased() == workspace.lowercased() && $0.openable && $0.write == .writable }
    }

    /* A family folder's top folder: its name and its family's, as the family's page shows them; nil for any other folder. */
    func familyRoot(_ id: String) -> (name: String, family: String)? {
        guard let groupId = familyRoots[id.lowercased()],
              let area = familyShown[groupId]?.areas.first(where: { $0.root?.id.lowercased() == id.lowercased() }) else { return nil }
        return (area.name ?? "Family folder", familyList?.first { $0.id == groupId }?.name ?? "the family")
    }

    /* Family folders this device may write in, for the move picker's top level beside Files. */
    var writableFamilyRoots: [(id: String, name: String, family: String)] {
        familyStates.flatMap { groupId, state -> [(id: String, name: String, family: String)] in
            guard case .accepted(let view) = state else { return [] }
            return view.areas.filter { state.writableArea($0.workspaceId) != nil }.compactMap { area in
                area.root.map { ($0.id, area.name ?? "Family folder", familyList?.first { $0.id == groupId }?.name ?? "the family") }
            }
        }.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
    }

    func familyFolderWritable(_ id: String) -> Bool {
        if let item = known(id) { return familyWritable(item) }
        // A family folder's top folder before its row is known: by route 25's root.
        guard let groupId = familyRoots[id.lowercased()],
              let area = familyShown[groupId]?.areas.first(where: { $0.root?.id.lowercased() == id.lowercased() }) else { return false }
        return familyWritable(workspace: area.workspaceId)
    }

    /* The family's verdict for an item as it is now; nil while it is being judged. */
    func familyVerdict(of item: Opened) -> FamilyVerdict? { familyBook.verdict(of: item.ref, node: item.node) }

    /* The text editor's row (nil: closed): its verdict is kept for it, apart from the listing's row (FamilyVerdictBook.hold). */
    func holdForEditor(_ item: Opened?) { familyBook.hold(item?.ref, node: item?.node) }

    /*
     * Each family folder item's mark and Info lines, judged once per version of its row, a family
     * at a time. A judgement publishes only for the session and the family's trust generation it
     * began under (FamilyVerdictBook): one that finishes after the family synced, was cleared or
     * judged again, or after trust changed, is dropped, and the newer one stands.
     */
    func judgeFamilyItems(_ items: [Opened], session: Session? = nil) async {
        guard let session = session ?? beginSession() else { return }
        let due = items.filter { isFamily($0) && familyVerdict(of: $0) == nil }
        for (groupId, group) in Dictionary(grouping: due, by: { familyAreaGroups[$0.node.workspaceId.lowercased()] ?? "" }) where !groupId.isEmpty {
            guard current(session) else { return }
            let trust = familyBook.capture(groupId)
            let nodes = group.map(\.node)
            // Published as the session's own work: a screen that stops waiting never leaves its rows without marks.
            _ = try? await inFamilyLanding(session, { await $0.verdicts(of: nodes, groupId: groupId) }, land: { result in
                guard case .success(let verdicts) = result, self.current(session) else { return }
                self.familyBook.publish(groupId, trust: trust, zip(group, verdicts).map { ($0.ref, $0.node, $1) })
            })
        }
    }

    /*
     * A family file's versions judged by its family (FamilySync.verdicts(of:in:)), for the versions list and
     * an earlier version's preview: dropped when the session changed meanwhile, the family judged again or cleared.
     */
    func judgeFamilyVersions(_ versions: [VersionListView], of item: Opened) async {
        guard !versions.isEmpty, let groupId = familyAreaGroups[item.ref.workspaceId.lowercased()], let session = beginSession() else { return }
        let list = FamilyVersionBook.Shown(ref: item.ref, groupId: groupId, node: item.node, versions: versions)
        familyVersions.show(list)
        await judge(list, session: session)
    }

    /* A list on screen judged under the family's trust as it is now; one that went from the screen meanwhile is left out. */
    private func judge(_ list: FamilyVersionBook.Shown, session: Session) async {
        guard current(session), familyVersions.shows(list) else { return }
        let trust = familyVersions.capture(list.groupId)
        guard let verdicts = try? await inFamily(session, { await $0.verdicts(of: list.versions, in: list.node, groupId: list.groupId) }), current(session) else { return }
        familyVersions.publish(list, trust: trust, verdicts)
    }

    /* A family's trust moved (a state published, pins or identities changed): nothing judged before stands, its rows' or its files' versions'. */
    private func familyTrustMoved(_ groupId: String) {
        familyBook.moved(groupId)
        familyVersions.moved(groupId)
    }

    /* Every family mark judged again (a sync accepted, pins or identities changed): what is on screen now, under a new trust generation. */
    func rejudgeFamilies(_ groupId: String? = nil, session: Session? = nil) async {
        guard let session = session ?? beginSession(), current(session) else { return }
        familyBook.moved(groupId)
        // The version lists of that family still on screen are judged again under the new trust.
        let lists = familyVersions.moved(groupId)
        let shown = (folders.values.flatMap { $0 } + recents + searchShown).filter { isFamily($0) }
        await judgeFamilyItems(shown, session: session)
        for list in lists { await judge(list, session: session) }
    }

    /*
     * Route 2, then every family checked on this phone. Opening Settings again within a minute
     * reuses what the last pass found; pulling to refresh always checks. A server without
     * families shows none.
     */
    func refreshFamilies(force: Bool = false, session: Session? = nil) async {
        guard let session = session ?? beginSession(), current(session) else { return }
        if !force, let at = familiesSyncedAt, Date().timeIntervalSince(at) < 60, familyList != nil, !familyListRefused, listenedFamilies?.standing.due != true { return }
        let listed = await listFamilies(session)
        if listed != nil, current(session) { familiesSyncedAt = Date() }
        // Each family checked in turn; a caller that stopped waiting starts no more checks (none of whose outcome is lost).
        // One pass: route 25 asked once for every family listed, by this task's own syncs only (FamilySync.inPass).
        await FamilySync.inPass {
            for summary in listed ?? [] {
                guard current(session), !Task.isCancelled, !familyListRefused else { return }
                await refreshFamily(summary, session: session)
            }
        }
    }

    /*
     * While HushOS is on screen: refreshFamilies, and the list asked for anew where that reused a pass from before the app came
     * back. Whether a stand-in takes over goes by a list asked for since (Here).
     */
    func refreshFamiliesOnScreen() async {
        guard let session = beginSession() else { return }
        await refreshFamilies(session: session)
        if current(session), familyListLastAsked.map({ $0 < Foreground.shared.since }) ?? true { _ = await listFamilies(session) }
    }

    /* Route 2, and what became of a family it stopped listing: the families it listed, nil without an answer. None is checked. */
    func listFamilies(_ session: Session) async -> [GroupSummary]? {
        let asked = ContinuousClock.now
        familyListAsked = asked
        familyListLastAsked = asked
        defer { if familyListAsked == asked { familyListAsked = nil; familyListTurn.over() } }
        // A family this phone holds that the list no longer names is asked about, and wiped only on the server's
        // not-member, so an open family page or folder leaves at once rather than at the next launch. What the list and
        // the removal check found lands as the session's own work, whoever asked (Account, a family page, the tick) and
        // whether or not it still waits (SessionGate.publish).
        let found = try? await inFamilyLanding(session, { sync in
            let found = try await sync.listReconciling()
            return (found, await !sync.unlisted(found.listed).isEmpty, sync.standing)
        }, land: { result in
            // A list that reaches the screens only after a later question was refused opens nothing: it is that refusal by now.
            let refused = (try? result.get())?.2.listRefusal
            switch refused.map(Result.failure) ?? result {
            case .success((let found, let unsettled, _)):
                self.familyListing = (asked, unsettled)
                for summary in found.listed { self.familyNames[summary.id] = summary.name }
                self.familyList = found.listed
                self.familiesServed = true
                for groupId in found.removed { self.removed(groupId) }
                for (groupId, words) in found.failed { self.couldntRemove(groupId, words) }
            case .failure(let error):
                self.listFailed(error, asked: asked, states: self.familyStates)
            }
        })
        // Set aside above, it is none for whoever asked either.
        return found.flatMap { $0.2.listRefusal == nil ? $0.0.listed : nil }
    }

    /* The list was last answered with a no, whoever asked: until one comes, no check of a family alone opens it. */
    private var familyListRefused: Bool { listenedFamilies?.standing.listRefusal != nil }

    /*
     * After a stop, or news of a take-over (FamilySync outdated the lists asked for before): the list and the family are read
     * again and say themselves what is so. A read already on its way ends first, since somebody may wait for it.
     */
    func readTakeoverAgain(_ groupId: String) async {
        guard let session = beginSession() else { return }
        while familyListAsked != nil, current(session) { await familyListTurn.wait() }
        guard current(session) else { return }
        let listed = await listFamilies(session)
        // Without an answer now, the next tick asks.
        if listed == nil, current(session) { familiesSyncedAt = nil }
        guard let summary = listed?.first(where: { $0.id == groupId }) else { return }
        while familySyncing.contains(groupId), current(session) { await familySyncTurn.wait() }
        await refreshFamily(summary, session: session)
    }

    /* The families' list was refused, whoever asked (photo backup, a transfer): what is open here closes at once, in its own session only (`attachFamilies`). */
    private func closeRefusedFamilies() {
        guard let met = listenedFamilies?.standing.refusal(after: familyRefusalsClosed) else { return }
        familyRefusalsClosed = met.refusals
        listFailed(met.why, asked: .now, states: familyStates)
    }

    private func listFailed(_ error: Error, asked: ContinuousClock.Instant, states: [String: FamilyState]) {
        let met = FamilyListFailure(error, served: familiesServed, states: states)
        if met.unserved {
            familyList = nil
            familiesServed = false
            familyListing = (asked, false)
        }
        // Refused, they close; no answer, and what was shown stays.
        for (groupId, state) in met.closed { close(groupId, state, problem: .family(FamilySync.checkProblem(state) ?? FamilyWords.openAgain)) }
    }

    /*
     * One family checked again, and who route 3 names in it. Skipped while a join screen is open
     * for it (that screen checks it), unless the join screen itself asks (`fromJoin`). While the
     * families' list is refused that is asked for instead: one that comes has every family in it checked.
     */
    func refreshFamily(_ summary: GroupSummary, fromJoin: Bool = false, session: Session? = nil) async {
        guard let session = session ?? beginSession(), current(session) else { return }
        if familyListRefused {
            await refreshFamilies(force: true, session: session)
            guard fromJoin, current(session), !familyListRefused else { return }
        }
        guard fromJoin || familyJoining[summary.id] == nil, familySyncing.begins(summary.id, shown: familyStates[summary.id]) else { return }
        // A reset cleared it already; the next session may be checking the same family by now.
        defer {
            if current(session) {
                let again = familySyncing.ends(summary.id, shown: familyStates[summary.id])
                familySyncTurn.over()
                if again {
                    let latest = familyList?.first { $0.id == summary.id } ?? summary
                    FamilySync.taskOutsidePass { await self.refreshFamily(latest, session: session) }
                }
            }
        }
        let asked = ContinuousClock.now
        let previous = familyStates[summary.id]
        // What the sync found lands as the session's own work, whoever asked and whether or not it still waits: a fork or
        // removal found by a sync whose page closed still clears the family's rows, pictures and queued uploads (show).
        _ = try? await inFamilyLanding(session, { sync in (await sync.syncRevised(summary), await sync.takeEnded()) }, land: { result in
            guard case .success(let found) = result else { return }
            // A 401 the sync met is any request's: the app asks whether the session ended.
            if let ended = found.1 { self.report(ended) }
            self.familyAsked[summary.id] = asked
            await self.show(found.0.state, of: summary, previous: previous, revision: found.0.revision, filesGeneration: found.0.filesGeneration, session: session)
        })
    }

    /*
     * A join that finished on the join screen: the family as its acceptance left it, shown as a
     * sync's would be, with route 2 read again so the row says it is in (no second acceptance).
     */
    /* `revision`: the join's, taken in the family's turn: a fork or removal found since by a check or sync is never covered. */
    func joined(_ groupId: String, _ state: FamilyState, revision: UInt64? = nil, session: Session? = nil) async {
        guard let session = session ?? beginSession(), current(session) else { return }
        let asked = ContinuousClock.now
        // Dropped (the session it began in ended) is not "no list": nothing of the old session is shown in the new one.
        guard let listed = await sessionGate.run(session, { vault -> [GroupSummary]? in try await FamilySync.shared(for: vault)?.list() }) else { return }
        switch listed {
        case .success(let list?):
            familyList = list
            familiesServed = true
            familiesSyncedAt = Date()
        case .success(nil):
            break
        case .failure(let error):
            listFailed(error, asked: asked, states: familyStates.merging([groupId: state]) { $1 })
        }
        guard current(session), listenedFamilies?.standing.holds(state) != true else { return }
        guard let summary = familyList?.first(where: { $0.id == groupId }) else {
            if publishFamily(state, of: groupId, revision: revision) { familyTrustMoved(groupId) }
            return
        }
        await show(state, of: summary, previous: familyStates[groupId], revision: revision, session: session)
    }

    /*
     * A sync's outcome a screen ran itself (Check it's Sam's "Getting the latest"), shown as any
     * sync's is when it is a later look at the family than what is shown (its revision, taken inside
     * the family's turn): a check queued behind a refresh shows what it found after it, a refusal as
     * much as a fork or a removal, and an older answer of any kind never covers a newer one.
     */
    func adopt(_ state: FamilyState, of summary: GroupSummary, revision: UInt64?, filesGeneration: UInt64? = nil, session: Session) async {
        guard current(session) else { return }
        await show(state, of: summary, previous: familyStates[summary.id], revision: revision, filesGeneration: filesGeneration, session: session)
    }

    /*
     * The member list read again after a change to it, whatever refresh is under way, and shown by the time this returns.
     * Its folders are listed again behind it: that can take a while, and nothing about the list waits for it.
     */
    func readAgain(_ summary: GroupSummary, session: Session) async {
        guard let found = try? await inFamily(session, { (await $0.syncRevised(summary), await $0.takeEnded()) }), current(session) else { return }
        if let ended = found.1 { report(ended) }
        Task.immediate { await adopt(found.0.state, of: summary, revision: found.0.revision, filesGeneration: found.0.filesGeneration, session: session) }
    }

    /*
     * Every family state shown goes through here, so each publication is counted (`familyGenerations`)
     * and ordered (`familyRevisions`): false, and nothing shown, when what is shown is a later look.
     * Without a revision (a join, a removal the list found) it is the latest now.
     */
    @discardableResult
    func publishFamily(_ state: FamilyState, of groupId: String, revision: UInt64? = nil) -> Bool {
        guard familyRevisions.admits(revision, of: groupId) else { return false }
        familyStates[groupId] = state
        familyGenerations.published(groupId)
        return true
    }

    /*
     * A member check and a refresh can show the same family at once: after every suspension this
     * goes on only while its publication is still the latest (`stillShown`), so an older result
     * never clears, deletes or redraws over a newer one.
     */
    private func show(_ state: FamilyState, of summary: GroupSummary, previous: FamilyState?, revision: UInt64? = nil, filesGeneration: UInt64? = nil,
                      session: Session) async {
        guard current(session) else { return }
        if listenedFamilies?.standing.holds(state) == true || FamilyReleases.staysClosed(familyStates[summary.id], after: state) { return familyRefreshed[summary.id, default: 0] += 1 }
        guard publishFamily(state, of: summary.id, revision: revision) else { return }
        let shownAs = familyGenerations.current(summary.id)
        func stillShown() -> Bool { current(session) && familyGenerations.current(summary.id) == shownAs }
        familyCheckedAt[summary.id] = Date()
        // Moved once this showing is done, its folders listed again (or a newer showing took over): a family page reads its
        // labels again on it, and a viewer whose file failed while the family wasn't open asks again.
        defer { familyRefreshed[summary.id, default: 0] += 1 }
        // Every family sync that found something moves its trust generation: a judgement from before it never publishes
        // after it. No answer says nothing new, so the marks already judged stay (the rows are still shown, read only).
        if FamilyVerdictBook.moves(after: state) { familyTrustMoved(summary.id) }
        guard let areas = try? await inFamily(session, { await $0.familyAreas() }) else { return }
        // Rows a proof or a forget let go of with their workspace (a share's, kept or opened before): off the screens, with
        // their pictures.
        if let gone = try? await inSession(session, { await $0.takeEvicted() }), !gone.isEmpty {
            thumbnails = thumbnails.filter { !gone.contains($0.key.nodeId) }
            dropRows(gone)
            offlineVersion += 1
        }
        // Which folders are family folders is only ever learned, never undone: kept whoever shows the family now.
        for (area, groupId) in areas { familyAreaGroups[area] = groupId }
        guard stillShown() else { return }
        if case .accepted(let view) = state {
            // In the Files app too: its location added (or kept) for this account, unless it was let go of, in any process,
            // since the check began. Only a sync carries that (a join's or a member check's acceptance adds nothing; the next
            // sync does).
            let vault = session.owner
            FamilyFilesDomains.shared.accepted(summary.id, name: summary.name, workspaces: view.areas.map(\.workspaceId),
                                               owner: AccountOwner(vault.api.session), observed: filesGeneration, session: vault.copySession,
                                               signedIn: vault.api.session)
            familyShown[summary.id] = view
            // Kept files that waited for the family to be accepted go now.
            BackgroundTransfers.shared.familyAccepted(summary.id)
            for root in view.areas.compactMap({ $0.root?.id.lowercased() }) { familyRoots[root] = summary.id }
            let groupId = summary.id
            guard let detail = await sessionGate.run(session, { await FamilySync.shared(for: $0)?.detail(groupId) }), stillShown() else { return }
            familyDetails[summary.id] = (try? detail.get()) ?? nil
            await noteStopKeys(groupId, session: session)
            // Listed again, not only judged again: a walk since may have re-keyed every row on screen.
            let areas = Set(familyAreaGroups.filter { $0.value == summary.id }.map(\.key))
            let roots = Set(view.areas.compactMap { $0.root?.id })
            let shown = folders.filter { id, items in roots.contains(id) || items.contains { areas.contains($0.node.workspaceId.lowercased()) } }.map(\.key)
            for id in shown {
                guard stillShown() else { return }
                await refresh(folder: id, session: session)
            }
            // Folders a refusal or fork took off screen open again now.
            for (id, problem) in folderProblems where familyGroup(ofFolder: id) == summary.id {
                guard stillShown() else { return }
                if case .family = problem { await refresh(folder: id, session: session) } else if problem == .removed { await refresh(folder: id, session: session) }
            }
            guard stillShown() else { return }
            await rejudgeFamilies(summary.id, session: session)
            // A key change this phone saw re-key a top folder: walked from here, as any member's device does.
            guard stillShown() else { return }
            startWalks(view, summary: summary, session: session)
            for area in view.areas where area.openable { Task { await loadFamilyGrants(area.workspaceId) } }
            // Its folders in search and Recent, in the background.
            Task {
                await self.indexFamilies(session)
                // Kept from a check that ran before the family was shown, told now that its items have names.
                await self.sayEnding()
            }
            startRekeys(view, summary: summary, session: session)
        } else if state.unanswered {
            // No answer: what this phone opened before stays on screen, read only.
        } else {
            var roots: [String] = []
            if case .accepted(let view)? = previous { roots = view.areas.compactMap { $0.root?.id } }
            // An app too old for the server says so in each folder's place: opening the family again wouldn't help.
            let words = if case .failed(let words, .outdated) = state { words } else { FamilyWords.openAgain }
            clearFamily(summary.id, roots: roots, details: state == .wiped, problem: state == .wiped ? .removed : .family(words))
            // Removed from the family: what was queued into its folders fails now, its plaintext removed.
            if state == .wiped {
                BackgroundTransfers.shared.endFamily(summary.id)
                // What was kept from it went with its keys.
                offlineVersion += 1
                sayFamilyRemovals()
            }
        }
    }

    /*
     * A family the server says this account is no longer in, found while it wasn't listed: shown as
     * a sync's `.wiped` is (the page says so in the web's words), everything drawn of it dropped, its
     * queued uploads failed and their plaintext removed. Its folders on screen say the web's words.
     */
    func removed(_ groupId: String) {
        var roots: [String] = []
        if case .accepted(let view)? = familyStates[groupId] { roots = view.areas.compactMap { $0.root?.id } }
        roots += familyRoots.filter { $0.value == groupId }.map(\.key)
        publishFamily(.wiped, of: groupId)
        familyCheckedAt[groupId] = Date()
        clearFamily(groupId, roots: roots, details: true, problem: .removed)
        BackgroundTransfers.shared.endFamily(groupId)
        // What was kept from it went with its keys.
        offlineVersion += 1
        sayFamilyRemovals()
        // Its pool and plan, if Settings showed them, stop showing: asked afresh, never kept from before.
        forgetPlan()
        accountGeneration += 1
        Task { await loadAccount() }
    }

    /*
     * A family the server says this account is no longer in, whose wipe waits for the guard it hands
     * back to be stored: shown as a sync's failed wipe is (the storage words), nothing of it left open
     * here, and its device record and guard kept, so the next pass asks again.
     */
    func couldntRemove(_ groupId: String, _ words: String) {
        close(groupId, .failed(words, .removal), problem: .family(FamilyWords.openAgain))
    }

    /* A family closed for what its list said: nothing of it is open here, and nothing of it goes from this phone. */
    private func close(_ groupId: String, _ state: FamilyState, problem: FolderProblem) {
        var roots: [String] = []
        if case .accepted(let view)? = familyStates[groupId] { roots = view.areas.compactMap { $0.root?.id } }
        roots += familyRoots.filter { $0.value == groupId }.map(\.key)
        publishFamily(state, of: groupId)
        familyCheckedAt[groupId] = Date()
        clearFamily(groupId, roots: roots, details: false, problem: problem)
    }

    /*
     * What this phone drew and decrypted of a family that isn't accepted now (the web's
     * deleteMirrors): its folders' lists, names, thumbnails and marks, and the plaintext copies
     * opened from them. The folders stay family folders, read only, for the session.
     */
    func clearFamily(_ groupId: String, roots: [String], details: Bool, problem: FolderProblem = .family(FamilyWords.openAgain)) {
        // Whatever folders it has here, none included.
        if details { (familyDetails[groupId], familyPlans[groupId]) = (nil, nil) }
        let areas = Set(familyAreaGroups.filter { $0.value == groupId }.map(\.key))
        guard !areas.isEmpty else { return }
        for area in areas { familyGrants[area] = nil }
        // Folders made here in its folders go with the rest of its rows (`known` must not find them).
        createdFolders.clear(workspaces: areas)
        pendingFolders.clear(workspaces: areas)
        familyVersions.cleared(groupId)
        var ids: Set<String> = []
        var folderIds = Set(roots)
        for (folderId, items) in folders {
            let family = items.filter { areas.contains($0.node.workspaceId.lowercased()) }
            ids.formUnion(family.map(\.id))
            folderIds.formUnion(family.filter(\.isFolder).map(\.id))
            if !family.isEmpty { ids.insert(folderId); folderIds.insert(folderId) }
        }
        ids.formUnion(roots)
        // Folders an earlier clear already dropped (a refusal, a fork) are still this family's, and are said anew.
        let cleared = familyFolders.filter { $0.value == groupId }.map(\.key)
        folderIds.formUnion(cleared)
        ids.formUnion(cleared)
        // Their rows go below; which family each folder was in stays, for the removal to stay said on a
        // refresh. Folders only: a file kept here would be asked for as a folder by every later recovery.
        for id in folderIds { familyFolders[id.lowercased()] = groupId }
        for id in ids {
            folders[id] = nil
            // Said in the folder's place, never as an empty folder.
            folderProblems[id] = problem
            names[id] = nil
            thumbnails = thumbnails.filter { $0.key.nodeId != id.lowercased() }
            try? FileManager.default.removeItem(at: FileManager.default.temporaryDirectory.appendingPathComponent("opened/own/\(id)", isDirectory: true))
        }
        // Every opened copy of the family's folders, those this session never listed included: never once this session ended.
        TemporaryCopies.forgetFamily(Array(areas), session: vault.copySession)
        // And what was said of items put right in them.
        forgetRestored(in: areas)
        // A listing of its folders that is out now never undoes this clear.
        familyListings.cleared(groupId)
        familyBook.moved(groupId)
        familyShown[groupId] = nil
        // Its folders' tag lists go with the rest of what this phone opened of them.
        for area in areas { tagLists.drop(area) }
        trashes[.family(groupId)] = nil
        takingIn.keepOnly { !areas.contains($0) }
        // Off search and Recent too: nothing of a family that isn't accepted is found or listed.
        dropFamilyIndexed(areas)
    }

    /* The family folders' rows in these workspaces, off search and Recent. */
    func dropFamilyIndexed(_ workspaces: Set<String>) {
        familyIndexedAreas = nil
        guard !workspaces.isEmpty else { return }
        func gone(_ item: Opened) -> Bool { workspaces.contains(item.node.workspaceId.lowercased()) }
        familyIndexed = familyIndexed.filter { !gone($0.value) }
        recents.removeAll(where: gone)
        latest.removeAll(where: gone)
        if let open = openFromByMe, gone(open) { openFromByMe = nil }
        catalogueVersion += 1
    }

    /*
     * The family folders in search and Recent (Vault+FamilyIndex): every accepted family's folders that opened are
     * indexed from their feeds, after the own catalogue, so Home's first rows never wait on families; then Recent is read
     * again over both and the family rows it shows are judged. A poll that changed nothing leaves what is shown as it is.
     * One at a time: a call while one runs asks for another pass. `driveAnswered`: a link that heard this drive's answer
     * reads them although the drive has no row that opens here; Recent then waits for the next pass.
     */
    func indexFamilies(_ session: Session? = nil, driveAnswered: Bool = false) async {
        guard catalogueReady || driveAnswered, let session = session ?? beginSession(), current(session) else { return }
        if familyIndexing { familyIndexAgain = true; return }
        familyIndexing = true
        defer { familyIndexing = false; familyIndexTurn.over() }
        repeat {
            familyIndexAgain = false
            let areas = familyShown.values.flatMap(\.areas).filter(\.openable).map(\.workspaceId)
            guard let touched = try? await inSession(session, { await $0.indexFamilyAreas(areas) }), current(session) else { return }
            let over = Set(areas.map { $0.lowercased() })
            if !touched.isEmpty || familyIndexedAreas != over {
                // Built over these once it is done, and only if nothing was dropped meanwhile.
                familyIndexedAreas = over
                guard let all = try? await inSession(session, { await $0.familyIndexed() }), current(session) else {
                    familyIndexedAreas = nil
                    return
                }
                // Only families still shown: one cleared while the pull was out stays off.
                let shown = Set(familyShown.values.flatMap(\.areas).map { $0.workspaceId.lowercased() })
                familyIndexed = Dictionary(all.filter { shown.contains($0.node.workspaceId.lowercased()) }.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
                if catalogueReady {
                    try? await loadRecents(session)
                    guard current(session) else { return }
                    recents.removeAll { isFamily($0) && !shown.contains($0.node.workspaceId.lowercased()) }
                } else { familyIndexedAreas = nil }
                catalogueVersion += 1
            }
            familyIndexTurn.over()
            await judgeFamilyItems(recents, session: session)
            // What is kept from each family follows the feeds just read.
            for groupId in familyShown.keys.sorted() { await followFamilyKept(groupId, session: session) }
        } while familyIndexAgain && current(session)
    }

    /* Which family a folder on screen belongs to: a top folder by route 25, anything else by its workspace. */
    /* Files is told `folder` changed: its family's location for a family folder, the drive's otherwise (`FilesDomain.signalFor`). */
    func signalFiles(folder: String?) {
        FilesDomain.signalFor(folderId: folder, familyGroup: folder.flatMap { familyGroup(ofFolder: $0) })
    }

    func familyGroup(ofFolder id: String) -> String? {
        if let group = familyRoots[id.lowercased()] ?? familyFolders[id.lowercased()] { return group }
        return known(id).flatMap { familyAreaGroups[$0.node.workspaceId.lowercased()] }
    }

    /* A folder listed, and the folders in it, kept against their family for the session (see `familyFolders`). */
    func noteFamilyFolders(_ id: String, children: [Opened]) {
        if let groupId = familyGroup(ofFolder: id) { familyFolders[id.lowercased()] = groupId }
        for child in children where child.node.isFolder {
            if let groupId = familyAreaGroups[child.node.workspaceId.lowercased()] { familyFolders[child.id.lowercased()] = groupId }
        }
    }

    /* A family folder on screen checks its family again when the last check is older than `maxAge`. */
    func refreshFamilyIfStale(folder id: String, maxAge: TimeInterval, session: Session? = nil) async {
        guard let groupId = familyGroup(ofFolder: id), let summary = familyList?.first(where: { $0.id == groupId }) else { return }
        if let at = familyCheckedAt[groupId], Date().timeIntervalSince(at) < maxAge { return }
        await refreshFamily(summary, session: session)
    }

    /* Check it's <name> for someone in a family, as its page opens it (Info's "Added by" on a first-seen writer). */
    struct FamilyMemberCheck: Identifiable {
        let check: MemberCheck
        let summary: GroupSummary
        let me: String
        let organizer: String?
        var id: String { check.id }
    }

    /* Nil when they aren't in the family's accepted member list now, or the family isn't listed: their own check instead. */
    func memberCheck(groupId: String, userId: String) -> FamilyMemberCheck? {
        guard let summary = familyList?.first(where: { $0.id == groupId }) else { return nil }
        let view: FamilyView? = if case .accepted(let accepted)? = familyStates[groupId] { accepted } else { familyShown[groupId] }
        guard let view, view.members.contains(where: { $0.userId.lowercased() == userId.lowercased() }) else { return nil }
        let me = vault.api.session.userId.lowercased()
        let named = familyDetails[groupId]?.members.filter { $0.state == "active" } ?? []
        func served(_ id: String) -> GroupDetail.Member? { named.first { $0.userId.lowercased() == id.lowercased() } }
        let who = served(userId)
        let organizer = view.members.first { $0.roles.contains("billing") && $0.userId.lowercased() != me }.flatMap { served($0.userId) }.map { HushOS.firstName($0.name) }
        return FamilyMemberCheck(check: MemberCheck(member: FamilyMemberRef(userId: userId, email: who?.email ?? "", name: who?.name ?? "Someone"), personal: false),
                                 summary: summary, me: served(me).map { HushOS.firstName($0.name) } ?? "you", organizer: organizer)
    }

    /* Try again on a family folder that couldn't be opened: the family checked again, then the folder, in one session. */
    func reopenFamilyFolder(_ id: String) async {
        guard let session = beginSession() else { return }
        if let groupId = familyGroup(ofFolder: id), let summary = familyList?.first(where: { $0.id == groupId }) {
            await refreshFamily(summary, session: session)
        } else {
            // In no list: only another opens it.
            await refreshFamilies(force: true, session: session)
        }
        guard current(session) else { return }
        await refresh(folder: id, session: session)
    }

    /*
     * How a member reads in a list: the roles in words, never colour alone (the web's rolesLine).
     * An organizer reads "Organizer" alone: "Manages the family" beside it only said it again.
     */
    static func rolesLine(_ roles: [String]) -> String {
        if roles.contains("billing") { return "Organizer" }
        if roles.contains("members") { return "Manages the family" }
        return "Member"
    }
}

/*
 * Where a stack goes in a family: its page, at its folders (from Files' top) or its people (from Settings), and a family
 * folder. Pushed by value, as a family folder's own rows push their subfolders (`Opened`): a value link in a view pushed
 * with NavigationLink(destination:) pops that view instead of pushing, so a family folder's subfolders never opened.
 * BrowseView and SettingsView declare the destinations at their stack's root (`familyDestinations`).
 */
enum FamilyRoute: Hashable {
    case folders(String)
    case people(String)
    case folder(String, String)
}

/* A leave that landed; leaving the same family again is another. */
struct LeftFamily: Equatable {
    let groupId: String
    let at = UUID()
}

extension View {
    /* A family's page and folders at a stack's root; `left` takes the stack back there once this person left the family. */
    func familyDestinations(store: DriveStore, left: @escaping () -> Void) -> some View {
        navigationDestination(for: FamilyRoute.self) { route in
            switch route {
            case .folders(let groupId): FamilyPage(groupId: groupId, part: .folders, left: left).environment(store)
            case .people(let groupId): FamilyPage(groupId: groupId, part: .people, left: left).environment(store)
            case .folder(let id, let title): FolderView(folderId: id, title: title).environment(store)
            }
        }
    }
}

/* A family's key-change walks on this phone, as its page says them: items done, and why a folder's walk stopped. */
struct FamilyWalkShown: Equatable {
    var done = 0
    /* By folder (lowercased): the words of the last stop. */
    var stopped: [String: String] = [:]
    /* By folder (lowercased): items with a share or link wait for the folder's list of shares, said as what comes next (WalkStopped.waiting). */
    var waiting: [String: String] = [:]
    /* By folder (lowercased): what a finished walk did with its shares and links, for the manager (design 3). */
    var carried: [String: FamilyCarryTotals] = [:]
}

extension DriveStore {
    /*
     * The store follows the session's family sync: every family it lets go of, from any path (a
     * sync, route 2's reconcile, a leave, a join, the background pass), reaches the screens; and
     * whether the background check is wanted reaches its scheduler.
     */
    func attachFamilies() {
        listenedFamilies?.detach()
        guard let families = FamilySync.shared(for: vault) else { return }
        listenedFamilies = families
        let vault = vault
        let session = vault.api.session
        // Handed the sync on each post, never holding it: a replaced session's sync and vault go with it.
        families.onReleases { [weak self] families in Task { @MainActor [weak self] in self?.applyReleases(families) } }
        families.familyWork.set { wanted in Task { @MainActor in FamilyWalkTasks.wanted(wanted, session: session) } }
        familyRefusalsClosed = 0
        families.standing.listen { [weak self, weak vault] in
            Task { @MainActor [weak self] in
                guard let self, let vault, self.vault === vault else { return }
                self.familyStandings += 1
                self.closeRefusedFamilies()
            }
        }
        vault.familyEnds.listen { [weak self, weak vault] in Task { @MainActor [weak self] in if let self, let vault, self.vault === vault { self.followEnds() } } }
        families.looks.listen { Task { @MainActor in Here.shared.look() } }
        Here.shared.attach(families, lost: { [weak self, weak vault] error in
            if let self, let vault, self.vault === vault { self.report(error) }
        }, readAgain: { [weak self] groupId in Task { await self?.readTakeoverAgain(groupId) } })
        // Anything posted before the store listened (a background pass that ran first).
        applyReleases(families)
        followEnds()
        if sharesEndingListener == nil {
            sharesEndingListener = NotificationCenter.default.addObserver(forName: FamilySharesEnding.notice, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor [weak self] in await self?.sayEnding() }
            }
        }
    }

    /*
     * Shares this device left off a folder's list as it wrote it again, still live (FamilySharesEnding): said once, to the
     * manager whose device did it, and kept until read. By item name where this device has them. Those of a folder not
     * shown yet (a background check ran before its family was) wait on disk until it is (`show`).
     */
    func sayEnding() async {
        guard let session = beginSession() else { return }
        let vault = session.owner
        for shares in vault.sharesEnding {
            guard let folder = familyShown.values.flatMap(\.areas).first(where: { $0.workspaceId.lowercased() == shares.workspaceId }) else { continue }
            var names: [String?] = []
            for id in shares.nodeIds { names.append(await vault.item(NodeRef(workspaceId: shares.workspaceId, nodeId: id))?.name) }
            // Another session's by now, the same account's included: what it says of itself is its own.
            guard current(session) else { return }
            if vault.toldSharesEnding(shares), let words = FamilySharingWords.ending(folder: folder.name, names: names) { notify(words, important: true, untilRead: true) }
        }
    }

    /* What the session's sync let go of, shown as each would be: a family route 2 lists, in its order; one it doesn't, as a removal. */
    func applyReleases(_ families: FamilySync) {
        guard FamilySync.shared(for: vault) === families, let session = beginSession() else { return }
        for release in families.releases.take() {
            let revised = release.revised
            if let summary = familyList?.first(where: { $0.id.lowercased() == release.groupId.lowercased() }) {
                // Its own work, never under a pass this was reached from.
                FamilySync.taskOutsidePass { await self.adopt(revised.state, of: summary, revision: revised.revision, session: session) }
            } else { landUnlisted(release.groupId, revised) }
        }
    }

    /* What came of a family the list doesn't name. */
    private func landUnlisted(_ groupId: String, _ revised: FamilySync.Revised) {
        switch revised.state {
        case .wiped: removed(groupId)
        case .failed(let words, _): couldntRemove(groupId, words)
        default: break
        }
    }

    // MARK: Leaving

    /* Leave family pressed: the dialog opens for the family, unless a leave is in flight. */
    func askLeave(_ groupId: String) {
        guard leaving?.busy != true else { return }
        leaving = LeaveDialog(groupId: groupId)
    }

    /* Cancel: nothing while a leave is in flight. */
    func dismissLeave() {
        guard leaving?.busy != true else { return }
        leaving = nil
    }

    /*
     * The dialog's Leave family: route 20 with the plans it named, once. What leaving let go of lands
     * as the session's own work whether or not the page is still open; the dialog then closes, or
     * says why it was refused, or names the plans leaving ends for the next press.
     */
    func confirmLeave(name: String) {
        guard var dialog = leaving, let plans = dialog.confirm() else { return }
        leaving = dialog
        let (groupId, told, endLinks) = (dialog.groupId, dialog.asked.told, dialog.asked.endsLinks)
        Task {
            do {
                let outcome = try await inFamilyLanding(nil, { try await $0.leave(groupId, endsLapsed: plans, waiting: told, endLinks: endLinks) }, land: { result in
                    if case .success(.left(let removed, _)) = result { await self.landLeave(groupId, removed) }
                })
                guard var current = leaving, current.groupId == groupId else { return }
                // Dropped with its session (a sign-out meanwhile): nothing more is said of it.
                guard let outcome else {
                    leaving = nil
                    return
                }
                if current.answered(outcome) {
                    leaving = nil
                    if case .left(let removed, _) = outcome { announceLeft(name, removed) }
                    leftFamily = LeftFamily(groupId: groupId)
                } else {
                    leaving = current
                    // Its plan is over by then, and is read again.
                    if case .filesWaiting(let refusal) = outcome, refusal.planStopped {
                        forgetPlan()
                        accountGeneration += 1
                        await readFamilyPlan(groupId)
                    }
                }
            } catch {
                if endsSession(error) {
                    report(error)
                    leaving = nil
                    return
                }
                leaving?.failed(FamilyWords.error(error))
            }
        }
    }

    /*
     * A leave that landed, for the session: the family shown as removed (or as a wipe that couldn't
     * finish), its walks dropped, route 2 read again, and Settings' plan and storage read again so
     * the family's pool and plan stop showing.
     */
    private func landLeave(_ groupId: String, _ removed: FamilySync.Revised) async {
        landUnlisted(groupId, removed)
        familyWalks[groupId] = nil
        familyPlans[groupId] = nil
        forgetPlan()
        accountGeneration += 1
        await refreshFamilies(force: true)
    }

    private func announceLeft(_ name: String, _ removed: FamilySync.Revised) {
        if case .wiped = removed.state {
            notify("You left \(name)")
        } else {
            // iOS has no lock: signing out is what clears what this device kept.
            notify("Some family data is still on this device. Sign out to clear it.",
                   important: true)
        }
    }

    // MARK: Walks

    /*
     * The key-change walks this phone has its own reason to run in an accepted family
     * (FamilyArea.walkTarget), one per folder, each to its end in the session's own task. One that
     * stops says why on the family's page and waits before it's tried again (30 seconds, doubling
     * to 10 minutes); the background check is asked for soon either way.
     */
    func startWalks(_ view: FamilyView, summary: GroupSummary, session: Session) {
        let groupId = summary.id
        let rotating = Set(view.areas.filter(\.rotating).map { $0.workspaceId.lowercased() })
        if var shown = familyWalks[groupId] {
            shown.stopped = shown.stopped.filter { rotating.contains($0.key) }
            shown.waiting = shown.waiting.filter { rotating.contains($0.key) }
            familyWalks[groupId] = rotating.isEmpty && shown.carried.isEmpty ? nil : shown
        }
        for target in view.areas.compactMap(\.walkTarget) {
            let workspace = target.workspaceId.lowercased()
            if walking.contains(workspace) { continue }
            if let ended = walkEnded[target.key], Date() < ended.until { continue }
            walking.insert(workspace)
            FamilyWalkTasks.soon(session: vault.api.session)
            // The walk's own work, never under the pass that started it: its last sync reads the folders as they are then.
            FamilySync.taskOutsidePass { [self] in
                defer { walking.remove(workspace) }
                do {
                    let walked = try await inFamily(session) { families in
                        try await families.walk(groupId, target, byItself: true, progress: { done in
                            Task { @MainActor [weak self] in self?.familyWalks[groupId, default: FamilyWalkShown()].done = done }
                        })
                    }
                    guard let walked else { return }
                    if case .walked(let totals) = walked, !totals.isEmpty { familyWalks[groupId, default: FamilyWalkShown()].carried[workspace] = totals }
                    walkEnded[target.key] = nil
                    familyWalks[groupId]?.stopped[workspace] = nil
                    familyWalks[groupId]?.waiting[workspace] = nil
                    await refreshFamily(summary, session: session)
                } catch {
                    if endsSession(error) {
                        report(error)
                        return
                    }
                    if let stopped = error as? WalkStopped, stopped.waiting {
                        // Nothing failed: its shared items wait for the folder's list. Two minutes, no attempt counted (the web's walks.ts).
                        walkEnded[target.key] = (walkEnded[target.key]?.attempts ?? 0, Date().addingTimeInterval(120))
                        familyWalks[groupId, default: FamilyWalkShown()].stopped[workspace] = nil
                        familyWalks[groupId, default: FamilyWalkShown()].waiting[workspace] = stopped.message
                        FamilyWalkTasks.soon(session: vault.api.session)
                        return
                    }
                    familyWalks[groupId]?.waiting[workspace] = nil
                    let attempts = (walkEnded[target.key]?.attempts ?? 0) + 1
                    walkEnded[target.key] = (attempts, Date().addingTimeInterval(min(600, 30 * pow(2, Double(attempts - 1)))))
                    familyWalks[groupId, default: FamilyWalkShown()].stopped[workspace] = Self.walkWords(error)
                    // One only an update finishes is left alone, until something in its folder changed.
                    if error as? WalkStopped == .outdated { return }
                    FamilyWalkTasks.soon(session: vault.api.session)
                }
            }
        }
    }

    /*
     * After a family check (`rekeyDueItems`): on a manager's device, items whose share or link ended get new keys
     * (docs/family-sharing-design.md 4), each writable folder's in turn; on every member's, an item's key change it
     * started goes on, and each folder's list of shares is read, so what is on it now outlives whoever made it. Before all
     * of that, a manager's phone finishes what someone who left leaves to do (`finishDue`). One pass
     * per family at a time; asked for while one runs, the latest runs after it (FamilyPasses).
     */
    func startRekeys(_ view: FamilyView, summary: GroupSummary, session: Session) {
        // Removals from a folder's list an earlier end still owes, for anyone (FamilySharesPending).
        FamilySync.taskOutsidePass { [vault] in _ = try? await vault.retryPendingRemovals(view) }
        familyPasses.ask(summary.id, while: { [weak self] in self?.current(session) ?? false }) { [self] in
            // Something landed: the family was read again, and that check asked for the rest.
            guard await !finishDue(view, summary: summary, session: session), current(session) else { return }
            let done: [String: [FamilyRekey]]?
            do {
                done = try await inFamily(session) { families in try await families.rekeyDueItems(view) }
            } catch {
                if endsSession(error) { report(error) }
                return
            }
            // A key change that landed may have started a folder's tags again empty: said, as every kept call's end is.
            await sayKeptEnds(session)
            let rekeyed = done?.values.contains { $0.contains { if case .rekeyed = $0 { true } else { false } } } ?? false
            if rekeyed {
                await refreshFamily(summary, session: session)
            }
        }
    }

    /*
     * What is due in the family (`FamilySync.runDue`), after a check that found any: the departed marked left, folders
     * given the new keys they are owed. Quiet but for a refusal, said once a session; what got no answer goes on at the
     * next check. Whether something landed, the family read again.
     */
    private func finishDue(_ view: HushOSKit.FamilyView, summary: GroupSummary, session: Session) async -> Bool {
        let groupId = summary.id
        let detail = familyDetails[groupId]
        let due = try? await inFamily(session) { families in (now: await families.dueNow(view, detail), waiting: await families.accountsChanged(groupId)) }
        guard let due, current(session) else { return false }
        // Another manager may have let somebody back in meanwhile.
        accountsChanged[groupId] = due.waiting
        guard due.now else { return false }
        dueRunning.insert(groupId)
        defer { if current(session) { dueRunning.remove(groupId) } }
        var landed = false
        do {
            guard let done = try await inFamily(session, { try await $0.runDue(summary) }), current(session) else { return false }
            for words in done.said where dueSaid.insert(words).inserted { manageNotices.untilRead(words) }
            landed = done.changed
        } catch {
            if endsSession(error) { report(error) }
        }
        await sayKeptEnds(session)
        await offerContinue(groupId, session)
        guard landed, current(session) else { return false }
        await refreshFamily(summary, session: session)
        return true
    }

    /* Whom Continue is offered for, as the family's page shows them: before a change that waits for it says so. */
    func offerContinue(_ groupId: String, _ session: Session) async {
        guard let waiting = try? await inFamily(session, { await $0.accountsChanged(groupId) }), current(session) else { return }
        if accountsChanged[groupId] != waiting { accountsChanged[groupId] = waiting }
    }

    /* Continue on "Sam’s account changed" (the web's ChangedMembers): all of them in one change (FamilySync.letBackIn). */
    func letBackIn(_ groupId: String, _ people: [FamilyMemberRef], checked: ContactPin? = nil) {
        guard !lettingBackIn, !people.isEmpty, let summary = familyList?.first(where: { $0.id == groupId }), let session = beginSession() else { return }
        lettingBackIn = true
        Task {
            defer { if current(session) { lettingBackIn = false } }
            do {
                guard let end = try await inFamily(session, { families in
                    try await families.letBackIn(summary, people, checked: checked) { Task { @MainActor in if self.current(session) { await self.trustMoved() } } }
                }), current(session) else { return }
                await sayKeptEnds(session)
                let waiting = try await inFamily(session) { await $0.accountsChanged(groupId) }
                guard current(session) else { return }
                accountsChanged[groupId] = waiting
                switch end {
                case .landed(let lostRole, let left):
                    notify(Self.letBackInWords(people.filter { !left.contains($0) }, lostRole: lostRole, left: left))
                    await refreshFamily(summary, session: session)
                case .unconfirmed:
                    notify("Saved. HushOS is still checking the family.")
                    await refreshFamily(summary, session: session)
                case .said(let words): manageNotices.untilRead(words)
                // Their keys changed again since the check: the page's Continue says so.
                case .otherKeys: await refreshFamily(summary, session: session)
                case .wiped: await refreshFamilies(force: true, session: session)
                }
            } catch {
                guard current(session) else { return }
                if endsSession(error) { report(error) } else { manageNotices.untilRead(FamilyWords.error(error)) }
            }
        }
    }

    /* They match on someone whose account changed, begun on the family's page: back in over the keys just checked, when nobody else waits (goesBackIn). */
    func checkedBack(_ groupId: String, _ person: FamilyMemberRef, _ pin: ContactPin) {
        guard manages(groupId), let me = beginSession()?.owner.api.session.userId, goesBackIn(person.userId, waiting: accountsChanged[groupId], me: me) else { return }
        letBackIn(groupId, [person], checked: pin)
    }

    /* A pin moved: what was shared with them sealed again, then whom signatures count for, families and shares judged again. */
    func trustMoved() async {
        guard let session = beginSession() else { return }
        _ = try? await session.owner.upgradeShares()
        guard current(session) else { return }
        await refreshSigners()
        await refreshMounts()
    }

    /* A name from HushOS as a sentence says it: cleaned as every name is (shownName), then its first word. */
    static func shownFirst(_ name: String) -> String { HushOS.firstName(shownName(name: name) ?? "Someone") }

    /* The web's title, and its line about whoever managed the family before. */
    static func letBackInWords(_ people: [FamilyMemberRef], lostRole: [FamilyMemberRef], left: [FamilyMemberRef] = []) -> String {
        let names = { (some: [FamilyMemberRef]) in namesInWords(some.map { shownFirst($0.name) }) }
        if people.isEmpty { return "\(names(left)) left the family" }
        let landed = "\(names(people)) \(people.count == 1 ? "has" : "have") the family folders again"
        return lostRole.isEmpty ? landed : "\(landed). You can let \(names(lostRole)) manage again from their \(lostRole.count == 1 ? "row" : "rows")."
    }

    static func namesInWords(_ names: [String]) -> String {
        names.count > 1 ? names.dropLast().joined(separator: ", ") + " and " + names.last! : names.first ?? ""
    }

    /* Why a walk stopped, in the web's words. */
    static func walkWords(_ error: Error) -> String {
        if let stopped = error as? WalkStopped { return stopped.message }
        if case DriveAPIError.server(_, let message) = error, !message.isEmpty { return message }
        return ErrorWords.say(error, otherwise: WalkStopped.couldNotFinish.message) ?? WalkStopped.couldNotFinish.message
    }
}


/*
 * Settings' family rows: one per family, opening its people, with what this person is in it. Somebody in none is
 * told where one is made, with nothing to press (App Review 3.1.1); no row on a server without families, or before it answered.
 */
struct FamilySettingsRows: View {
    @Environment(DriveStore.self) private var store

    var body: some View {
        if let list = store.familyList, !list.isEmpty {
            ForEach(list) { family in
                NavigationLink(value: FamilyRoute.people(family.id)) { FamilyRow(family: family) }.alpineRow()
            }
        } else if store.familiesServed == true {
            SettingsRow(symbol: "person.2", title: "Family", note: "Made on the web").alpineRow()
        }
    }
}

private struct FamilyRow: View {
    let family: GroupSummary

    var body: some View {
        HStack(spacing: Alpine.Space.s3) {
            PersonAvatar(name: family.name, seed: family.id, size: 30)
            ViewThatFits(in: .horizontal) {
                HStack(spacing: Alpine.Space.s2) {
                    Text(family.name).foregroundStyle(Alpine.ink).lineLimit(1)
                    FamilyStateBadge(groupId: family.id)
                    Spacer(minLength: 0)
                    role.lineLimit(1)
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text(family.name).foregroundStyle(Alpine.ink).lineLimit(2)
                    role
                    FamilyStateBadge(groupId: family.id)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .contentShape(Rectangle())
        // The divider starts under the name, as under the other rows, not under the picture's initials.
        .alignmentGuide(.listRowSeparatorLeading) { _ in 30 + Alpine.Space.s3 }
        .accessibilityElement(children: .combine)
    }

    private var role: some View {
        Text(family.state == "accepted" ? "Waiting to join" : DriveStore.rolesLine(family.roles)).foregroundStyle(Alpine.inkMuted)
    }
}

/* The family's row as the first card of Files' list. */
struct FamilyPlacesSection<Header: View>: View {
    let families: [GroupSummary]
    let disabled: Bool
    @ViewBuilder let header: () -> Header

    var body: some View {
        Section {
            ForEach(families) { family in
                NavigationLink(value: FamilyRoute.folders(family.id)) { FamilyPlaceRow(family: family) }
                    .itemRow()
                    .disabled(disabled)
            }
        } header: { header() }
    }
}

/* What this phone's check of a family found, when it is out of the ordinary. */
private struct FamilyStateBadge: View {
    @Environment(DriveStore.self) private var store
    let groupId: String

    var body: some View {
        switch store.familyStates[groupId] {
        case .fork: StateBadge(text: "Shown differently", danger: true)
        case .failed: StateBadge(text: "Couldn’t check", danger: false)
        default: EmptyView()
        }
    }
}

/*
 * The family in Files, above the folders of this person's own (the web's sidebar has it under My
 * files): its avatar and name, and how many people wait to be let in for those who manage it. It is
 * a place, not an item: no menu, never sorted, filtered or picked.
 */
struct FamilyPlaceRow: View {
    @Environment(DriveStore.self) private var store
    let family: GroupSummary

    private var waiting: Int { store.waitingInFamily(family.id) }

    var body: some View {
        HStack(spacing: Alpine.Space.s3) {
            PersonAvatar(name: family.name, seed: family.id)
            VStack(alignment: .leading, spacing: 2) {
                Text(family.name).font(Theme.Text.headline).foregroundStyle(Alpine.ink).lineLimit(1)
                if family.state == "accepted" { Text("Waiting to join").font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted).lineLimit(1) }
            }
            Spacer(minLength: 0)
            FamilyStateBadge(groupId: family.id)
            if waiting > 0 {
                Text(String(waiting)).font(Theme.Text.footnote.weight(.semibold)).monospacedDigit().foregroundStyle(Alpine.onTint)
                    .padding(.horizontal, 7).frame(minWidth: 22, minHeight: 22)
                    .background(Alpine.tint, in: Capsule())
                    .accessibilityLabel("\(waiting) waiting for you")
            }
        }
        .frame(minHeight: Theme.row)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}

/*
 * The hard warning (docs/optional-verification.md 6.11, the web's ForkAlert): the family's member
 * list was shown differently to this person. Calm words in the warning colours, never the danger
 * ones, with both sides under Technical details.
 */
struct FamilyForkSection: View {
    let name: String
    let fork: FamilyFork
    /* The organizer's first name, when it is someone else: who to tell. */
    var organizer: String? = nil

    var body: some View {
        Section {
            VStack(alignment: .leading, spacing: Alpine.Space.s2) {
                Label("\(name) looks different on this device", systemImage: "exclamationmark.triangle")
                    .font(Theme.Text.headline).foregroundStyle(Alpine.warning)
                Text("Changes are paused here. Tell \(organizer ?? "the others"), and check each other from the family page.")
                    .font(Theme.Text.callout).foregroundStyle(Alpine.ink)
            }
            .padding(.vertical, Alpine.Space.s1)
            .listRowBackground(Alpine.warningSoft)
            DisclosureGroup("Technical details") {
                fact(fork.memberList ? "Member list version" : "Family key version", String(fork.version))
                ForEach(fork.sides, id: \.digest) { side in
                    VStack(alignment: .leading, spacing: 2) {
                        Text("From \(side.from.joined(separator: ", "))").font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted)
                        Text(side.digest).font(.footnote.monospaced()).foregroundStyle(Alpine.ink).textSelection(.enabled)
                    }
                }
            }
            .tint(Alpine.ink)
            .listRowBackground(Alpine.warningSoft)
        }
    }

    private func fact(_ label: String, _ value: String) -> some View {
        HStack {
            Text(label).foregroundStyle(Alpine.inkMuted)
            Spacer()
            Text(value).monospacedDigit().foregroundStyle(Alpine.ink)
        }
    }
}

/* A status in words on its soft fill, drawn as the Unverified mark is: never colour alone. */
private struct StateBadge: View {
    let text: String
    let danger: Bool

    var body: some View {
        HStack(spacing: 3) {
            Image(systemName: danger ? "exclamationmark.triangle" : "exclamationmark.shield").accessibilityHidden(true)
            Text(text)
        }
        .font(Theme.Text.footnote.weight(.semibold))
        .foregroundStyle(danger ? Alpine.danger : Alpine.warning)
        .lineLimit(1)
        .fixedSize()
        .padding(.horizontal, 6).padding(.vertical, 2)
        .background(danger ? Alpine.dangerSoft : Alpine.warningSoft, in: RoundedRectangle(cornerRadius: Alpine.Radius.chip, style: .continuous))
    }
}

/*
 * One family, one page in four parts (the web's tabs): Folders, People, Sharing, and Plan and storage where there is
 * something in it. Files opens it on its folders, Settings on its people. What this phone's check of the family found (the
 * hard warning, Couldn't check, not in it any more, what is being finished) stands over every part, and its join takes the
 * page's place. The bar holds the part's one way to add, and a menu with Rename family, Technical details and Leave family.
 */
struct FamilyPage: View {
    enum Part: Hashable {
        case folders, people, sharing, plan

        var title: String {
            switch self {
            case .folders: "Folders"
            case .people: "People"
            case .sharing: "Sharing"
            case .plan: "Plan and storage"
            }
        }
    }

    @Environment(DriveStore.self) private var store
    let groupId: String
    let left: () -> Void
    /* The part asked for last; `showing` is what the page can show of it. */
    @State private var part: Part

    init(groupId: String, part: Part, left: @escaping () -> Void) {
        self.groupId = groupId
        self.left = left
        _part = State(initialValue: part)
    }

    /* On screen: the page can be up in Files and Settings at once, so only the one seen draws the store's dialogs. */
    @State private var shown = false

    private var summary: GroupSummary? { store.familyList?.first { $0.id == groupId } }
    /* Its name as route 2 last named it: a family it no longer lists (a removal) keeps its name on the page that says so. */
    private var name: String { summary?.name ?? store.familyNames[groupId] ?? "Family" }
    private var state: FamilyState? { store.familyStates[groupId] }
    private var view: Accepted? {
        if case .accepted(let view) = state { return view }
        // No answer: what was accepted last is still what this phone holds open, read only.
        if state?.unanswered == true { return store.familyShown[groupId] }
        return nil
    }

    typealias Accepted = HushOSKit.FamilyView

    private var joining: Bool { state == .waiting || state == .unchecked }

    /* Who this person checked in the family, on this phone (3.8), as read for one member list and trust load: nil until read, or when it couldn't be (no labels then). */
    @State private var labels: MemberLabels?
    /* The checks couldn't be read here: said on each row, where no label would now look like "not verified". */
    @State private var unread = false
    @State private var showingTechnical = false
    /* Whom this person's family check was with: their own words check them once their keys changed since (6.10). */
    @State private var checkedWith: String?
    /* Moved after every check, so the labels are read again. */
    @State private var checks = 0
    @State private var checking: MemberCheck?
    /* "Waiting for Sam" while the join below waits: the page's title, as the web's. */
    @State private var waitTitle: String?

    private var me: String { store.vault.api.session.userId.lowercased() }
    private var named: [GroupDetail.Member] { store.familyDetails[groupId]?.members.filter { $0.state == "active" } ?? [] }

    private func served(_ userId: String) -> GroupDetail.Member? { named.first { $0.userId.lowercased() == userId.lowercased() } }

    /* The organizer's first name, when it is someone else. */
    private var organizer: String? {
        guard let view, let entry = view.members.first(where: { $0.roles.contains("billing") && $0.userId.lowercased() != me }),
              let member = served(entry.userId) else { return nil }
        return firstName(member.name)
    }

    private var manages: Bool { store.manages(groupId) }
    private var plan: FamilyPlanShown {
        let detail = store.familyDetails[groupId]
        return FamilyPlanShown.of(store.familyPlans[groupId]) { read in
            read.plan.flatMap { FamilyPlanLines.of($0, groupId: groupId, me: me, roles: summary?.roles ?? [], members: detail?.members, seats: detail?.seats, allowance: read.allowance) }
        }
    }
    private var parts: [Part] { [.folders, .people, .sharing] + (plan == .nothing ? [] : [.plan]) }
    private var showing: Part { parts.contains(part) ? part : .folders }

    var body: some View {
        List {
            if joining {
                // Accepted but not let in, or let in with nothing on this phone or account checking the family yet:
                // the join screen is where that goes on (the web's family page redirects to it too).
                JoinSections(groupId: groupId, family: name, title: { waitTitle = $0 })
            } else if let view {
                // A row, not a section's header: as a header VoiceOver found one empty heading and none of the parts.
                Section { PartPicker(parts: parts, shown: Binding(get: { showing }, set: { part = $0 })).bareRow(bottom: 0) }
                alerts
                switch showing {
                case .folders:
                    waitingNotice
                    folders(view)
                case .people:
                    if manages, let summary { FamilyManageSections(summary: summary) }
                    members(view)
                    if manages { FamilyInvitationsSection(groupId: groupId) }
                case .sharing:
                    if let summary { FamilySharingSections(summary: summary, view: view) }
                case .plan:
                    FamilyPlanSections(shown: plan) { Task { await store.readFamilyPlan(groupId) } }
                }
            } else {
                alerts
                if state == nil || store.familySyncing.contains(groupId) {
                    Section { ProgressView().frame(maxWidth: .infinity).padding(.vertical, Alpine.Space.s4).bareRow() }
                }
            }
        }
        .listStyle(.insetGrouped)
        .alpineGrouped()
        .listSectionSpacing(Alpine.Space.s4)
        .screenChrome(title: joining ? (waitTitle ?? "Join \(name)") : name) {
            if !joining {
                if manages, view != nil {
                    switch showing {
                    case .folders:
                        Button { store.askNewFolder(groupId) } label: { Image(systemName: "folder.badge.plus") }.accessibilityLabel("New family folder")
                    case .people:
                        Button { store.askInvite(groupId) } label: { Image(systemName: "person.badge.plus") }.accessibilityLabel("Invite someone")
                    case .sharing, .plan:
                        EmptyView()
                    }
                }
                pageMenu
            }
        }
        .onAppear { shown = true }
        .onDisappear { shown = false }
        // Pulled: the family checked again, and a manager's lists read again.
        .refreshable { await store.refreshManagedPage(groupId) }
        .task {
            if store.familyList == nil { await store.refreshFamilies() } else if let summary { await store.refreshFamily(summary) }
        }
        // A manager's lists: kept calls sent again, then who waits and the open invitations, again whenever the member list moves.
        .task(id: "\(groupId)-\(store.manages(groupId))-\(view?.rosterDigest ?? "")") {
            guard let summary else { return }
            if store.manages(groupId) { await store.loadManaged(summary) } else { await store.letGoOfRemovals(summary) }
        }
        .task(id: store.manages(groupId)) { if store.manages(groupId) { await store.noteStandIns() } }
        // The plan, with this account's own figures for what is free: again after every finished check of the family.
        .task(id: "\(summary?.state ?? "")-\(store.familyRefreshed[groupId] ?? 0)") {
            if summary?.state == "active" { await store.readFamilyPlan(groupId) }
        }
        // Who is in the family, read here even when its check didn't accept it (a fork, a failed check after a cold start),
        // so the menu says up front what the server would refuse.
        .task(id: "\(summary?.state ?? "")-\(state == nil)") {
            guard summary?.state == "active", state != nil, store.familyDetails[groupId] == nil else { return }
            let groupId = groupId
            if let detail = try? await store.inFamily(nil, { try await $0.members(groupId) }) {
                store.familyDetails[groupId] = detail
                await store.noteStopKeys(groupId)
            }
        }
        // A tapped "waiting to join" notice, with the page already open at another part.
        .onChange(of: store.letInOpening) { _, opening in if opening?.groupId == groupId { part = .people } }
        .modifier(FamilyManageDialogs(groupId: groupId, shown: shown))
        .modifier(FamilyRoleDialogs(groupId: groupId, shown: shown))
        .sheet(isPresented: $showingTechnical) { if let view { FamilyTechnicalSheet(view: view) } }
        // The labels are read again after every finished check of the family (pull to refresh included), every trust
        // reload and every check made here: a pin changed on another device never leaves someone shown Verified.
        .task(id: "\(view?.rosterDigest ?? "")-\(checks)-\(store.familyRefreshed[groupId] ?? 0)-\(store.trustGeneration)") {
            guard let view else { return }
            let trust = store.trustGeneration
            let groupId = groupId
            guard let session = store.beginSession() else { return }
            var read: MemberLabels?
            do { read = try await store.inFamily(session, { try await $0.memberStandings(view) }).map { MemberLabels($0, of: view, trust: trust) } } catch {
                if store.current(session), endsSession(error) { return store.report(error) }
            }
            let with = (try? await store.inFamily(session, { await $0.checkedFamilyWith(groupId) })) ?? nil
            // A newer read began (the list, a check or trust moved) or the session ended: an older read never lands last.
            guard !Task.isCancelled, store.current(session) else { return }
            labels = read
            unread = read == nil
            checkedWith = with
        }
        // The dialog's state is the store's (a scene change keeps it); Cancel and a swipe do nothing while a leave is in flight.
        .sheet(isPresented: Binding(get: { shown && store.leaving?.groupId == groupId }, set: { if !$0 { store.dismissLeave() } })) {
            LeaveFamilySheet(name: name, members: store.familyDetails[groupId]?.members).environment(store)
        }
        // Left: back to Files' or Settings' own page.
        .onChange(of: store.leftFamily) { _, gone in if gone?.groupId == groupId { left() } }
        .sheet(item: $checking) { check in
            if let summary {
                MemberCheckSheet(check: check, summary: summary, me: served(me).map { HushOS.firstName($0.name) } ?? "you", organizer: organizer,
                                 checked: { pin in
                                     checks += 1
                                     // Their own words (`pin`): the check itself has their shares sealed again.
                                     Task { await store.refreshSigners(); await store.rejudgeFamilies(groupId) }
                                     if check.personal, let pin { store.checkedBack(groupId, check.member, pin) }
                                 },
                                 done: { checking = nil })
                    .environment(store)
            }
        }
    }

    @ViewBuilder private var alerts: some View {
        switch state {
        case .fork(let fork):
            FamilyForkSection(name: name, fork: fork, organizer: organizer)
        case .failed(let message, _):
            notice(title: "Couldn’t check \(name)", message: message, danger: false) {
                // A family route 2 no longer lists (a removal that couldn't be saved yet) is asked about by listing again.
                Button("Try again") { Task { if let summary { await store.refreshFamily(summary) } else { await store.refreshFamilies(force: true) } } }
                    .font(Theme.Text.callout.weight(.semibold)).foregroundStyle(Alpine.primary)
            }
        case .wiped:
            notice(title: "You’re not in \(name) any more", message: "What this device kept of the family has been cleared.", danger: false) { EmptyView() }
        case .unchecked, .waiting:
            // The join screen takes the page's place (body).
            EmptyView()
        case .accepted(let view):
            departures
            changedAccounts(view)
            keyChanges(view)
            if view.ownEntryWrong {
                // The web's words (family-page.tsx), in the warning colours.
                notice(title: "\(name) has your account wrong on this device", message: "Ask someone who manages the family to check it’s you, from the family’s page.",
                       danger: false) { EmptyView() }
            }
            if !view.ownEntryWrong && view.ownEntryBehind {
                Section {
                    Text("A manager’s device updates your account in \(name) the next time they open the family.")
                        .font(Theme.Text.callout).foregroundStyle(Alpine.ink).listRowBackground(Alpine.tint)
                }
            }
            ForEach(view.foreign, id: \.owner) { notice in
                self.notice(title: notice.title(family: name),
                            message: notice.body(family: name) { owner in store.familyList?.first { $0.id == owner }?.name },
                            danger: false) { EmptyView() }
            }
            if view.recordReset {
                Section {
                    Text("This device lost its saved check of \(name), so HushOS checked it again.")
                        .font(Theme.Text.callout).foregroundStyle(Alpine.ink).listRowBackground(Alpine.tint)
                }
            }
        case nil:
            EmptyView()
        }
    }

    /* Someone left (or their account went) and isn't marked left yet: a manager's phone finishes it. Named whatever their state now, as route 3 does. */
    @ViewBuilder private var departures: some View {
        let detail = store.familyDetails[groupId]
        let gone = detail?.due?.markLeft ?? []
        if store.manages(groupId), !gone.isEmpty {
            let who = gone.map { id in detail?.members.first { $0.userId.lowercased() == id.lowercased() }.map { firstName($0.name) } ?? "Someone" }
            let names = DriveStore.namesInWords(who)
            notice(title: "\(names) left the family. A manager must finish that before anyone joins or roles change.",
                   message: store.dueRunning.contains(groupId) ? "HushOS is finishing it on this device now."
                       : "HushOS tries again by itself.",
                   danger: false) { EmptyView() }
        }
    }

    /*
     * "Sam’s account changed" (the web's ChangedMembers): one notice for everybody it happened to, since every folder's new
     * keys go to every member. Continue lets them all back in; Check it’s Sam stays in their row's menu.
     */
    @ViewBuilder private func changedAccounts(_ view: Accepted) -> some View {
        let waiting = store.accountsChanged[groupId] ?? []
        let people = view.members.filter { waiting.contains($0.userId.lowercased()) && $0.userId.lowercased() != me }
            .compactMap { member in served(member.userId).flatMap { who in who.email.map { FamilyMemberRef(userId: member.userId, email: $0, name: who.name) } } }
        if store.manages(groupId), !people.isEmpty {
            let firsts = people.map { DriveStore.shownFirst($0.name) }
            notice(title: people.count == 1 ? "\(firsts[0])’s account changed" : "\(DriveStore.namesInWords(firsts.map { "\($0)’s" })) accounts changed",
                   message: "This happens when someone starts their account over. Continue to give \(DriveStore.namesInWords(firsts)) the family folders again.",
                   danger: false) {
                Button(store.lettingBackIn ? "Continuing…" : "Continue") { store.letBackIn(groupId, people) }
                    .buttonStyle(SecondaryCapsuleStyle()).disabled(store.lettingBackIn)
            }
        }
    }

    /*
     * A key change running in the family's folders (the web's KeyChanges): what is getting new keys
     * and how far this phone's walk is, and each folder whose walk stopped, with why and when it is
     * tried again.
     */
    @ViewBuilder private func keyChanges(_ view: Accepted) -> some View {
        let running = view.areas.filter(\.rotating)
        let walks = store.familyWalks[groupId]
        let nameOf: (String) -> String = { workspace in view.areas.first { $0.workspaceId.lowercased() == workspace.lowercased() }?.name ?? "A family folder" }
        if !running.isEmpty {
            let what = running.count == 1 ? "\(nameOf(running[0].workspaceId)) is getting new keys." : "\(running.count) folders are getting new keys."
            let done = walks?.done ?? 0
            let progress = done > 0 ? "\(done) \(done == 1 ? "item" : "items") done so far. " : ""
            // Items with a share or link wait for the folder's list: said with the walk, as what comes next.
            let waiting = (walks?.waiting ?? [:]).sorted { $0.key < $1.key }.first.map { " " + $0.value } ?? ""
            Section {
                VStack(alignment: .leading, spacing: Alpine.Space.s2) {
                    Text("Replacing keys in the family folders").font(Theme.Text.headline).foregroundStyle(Alpine.ink)
                    Text("\(what) \(progress)You can still open everything; uploads wait until it’s done.\(waiting)")
                        .font(Theme.Text.callout).foregroundStyle(Alpine.ink)
                }
                .padding(.vertical, Alpine.Space.s1)
                .listRowBackground(Alpine.tint)
            }
        }
        // What a finished walk did with a folder's shares and links: said to a manager (docs/family-sharing-design.md 3).
        if store.manages(groupId) {
            ForEach((walks?.carried ?? [:]).sorted { $0.key < $1.key }, id: \.key) { _, totals in
                Section {
                    ForEach(FamilySharingWords.carried(totals), id: \.self) { line in
                        Text(line).font(Theme.Text.callout).foregroundStyle(Alpine.ink).alpineRow()
                    }
                }
            }
        }
        ForEach((walks?.stopped ?? [:]).sorted { $0.key < $1.key }, id: \.key) { workspace, words in
            notice(title: "Replacing keys in \(nameOf(workspace)) stopped", message: words == WalkStopped.outdated.message ? words : "\(words) HushOS tries again by itself.",
                   danger: false) { EmptyView() }
        }
    }

    /*
     * What is done to the family itself: Rename family for those who manage it, Technical details, and Leave family, held
     * back with the reason when the member list already shows the server would refuse it (`FamilyLeave.blocker`). A family
     * that couldn't be checked, or shows another history, can still be left.
     */
    @ViewBuilder private var pageMenu: some View {
        let active = summary?.state == "active" && state != .wiped
        if active || view != nil {
            Menu {
                Group {
                    if manages, view != nil { Button("Rename family", systemImage: "pencil") { renameFamily() } }
                    if view != nil { Button("Technical details", systemImage: "info.circle") { showingTechnical = true } }
                    if active {
                        let offer = FamilyLeave.offered(userId: me, members: store.familyDetails[groupId]?.members)
                        Section {
                            Button(role: .destructive) { store.askLeave(groupId) } label: {
                                Text("Leave family")
                                if !offer.enabled { Text(offer.line) }
                                Image(systemName: "rectangle.portrait.and.arrow.right")
                            }
                            .disabled(!offer.enabled)
                        }
                    }
                }.menuItems()
            } label: {
                Image(systemName: "ellipsis")
            }
            .accessibilityLabel("More for \(name)")
        }
    }

    private func notice<Action: View>(title: String, message: String?, danger: Bool, @ViewBuilder action: () -> Action) -> some View {
        Section {
            VStack(alignment: .leading, spacing: Alpine.Space.s2) {
                Label(title, systemImage: danger ? "exclamationmark.triangle.fill" : "exclamationmark.circle")
                    .font(Theme.Text.headline).foregroundStyle(danger ? Alpine.danger : Alpine.warning)
                if let message { Text(message).font(Theme.Text.callout).foregroundStyle(Alpine.ink) }
                action()
            }
            .padding(.vertical, Alpine.Space.s1)
            .listRowBackground(danger ? Alpine.dangerSoft : Alpine.warningSoft)
        }
    }

    /* What the family's count in Files stands for, said where the page opens: who waits, and People, where they are let in. */
    @ViewBuilder private var waitingNotice: some View {
        let people = (store.waitingToJoin[groupId] ?? []).filter { !$0.inFamily }
        if manages, let first = people.first {
            Section {
                Button { part = .people } label: {
                    HStack(spacing: Alpine.Space.s3) {
                        if people.count == 1 { PersonAvatar(name: first.name, seed: first.userId) }
                        Text(people.count == 1 ? "\(lineName(first.name, email: first.email) ?? "Someone") is waiting to join" : "\(people.count) people are waiting to join").foregroundStyle(Alpine.ink)
                        Spacer(minLength: 0)
                        SettingsArrow(symbol: "chevron.right")
                    }
                    .padding(.vertical, Alpine.Space.s1).frame(minHeight: Theme.row).contentShape(Rectangle())
                }
                .itemRow()
            }
        }
    }

    @ViewBuilder private func folders(_ view: Accepted) -> some View {
        Section {
            if view.areas.isEmpty {
                // A manager makes one from the bar, so the line names only who can.
                EmptyStateView(title: "No family folders yet", message: store.manages(groupId) ? nil : "Someone who manages the family can make one.")
                    .bareRow(top: Alpine.Space.s8)
            }
            ForEach(view.areas.sorted { ($0.name ?? "").localizedStandardCompare($1.name ?? "") == .orderedAscending }) { area in
                if area.openable, let root = area.root {
                    NavigationLink(value: FamilyRoute.folder(root.id, area.name ?? "Family folder")) { folderRow(area) }
                        .itemRow()
                        .contextMenu {
                            Group {
                                keepMenu(area, root: root)
                                folderMenu(area, rootId: root.id)
                            }.menuItems()
                        }
                } else {
                    folderRow(area).itemRow()
                        .contextMenu { folderMenu(area, rootId: nil).menuItems() }
                }
            }
        }
    }

    /* The web's Rename family: the name prefilled, Save; the store sends it and says how it went. */
    private func renameFamily() {
        TextPrompt.present(
            title: "Rename family", message: nil, text: name, placeholder: "Name", action: "Save", selectStem: false,
            validate: { $0.trimmingCharacters(in: .whitespaces).isEmpty ? "Enter a name." : ($0.count > 400 ? "That name is too long." : nil) }
        ) { renamed in
            let clean = renamed.trimmingCharacters(in: .whitespaces)
            guard clean != name else { return }
            store.renameFamily(groupId, to: clean)
        }
    }

    /* Keep on this phone, for a whole family folder: as a shared folder's row offers it. */
    @ViewBuilder private func keepMenu(_ area: FamilyArea, root: NodeView) -> some View {
        if store.capabilities(ofFolder: root.id).keepOffline {
            let at = Offline.KeptID(id: root.id, workspaceId: root.workspaceId, family: groupId)
            switch store.keptState(at) {
            case .none:
                Button("Keep on this phone", systemImage: "arrow.down.circle") {
                    Task { if let folder = await store.vault.item(root.ref) { await store.keepFolder(folder) } }
                }
            case .fetching:
                Button("Keeping on this phone…", systemImage: "arrow.down.circle.dotted") {}.disabled(true)
            case .kept:
                Button("Remove from this phone", systemImage: "iphone.slash") {
                    store.removeKeptFolder(at, name: area.name ?? "Family folder")
                }
            }
        }
    }

    /*
     * A manager's folder menu, on a press and hold: Rename (only one whose top folder opened, and that can be written here,
     * has a name to change) and Delete family folder (any, as on the web: deleting adds no storage).
     */
    @ViewBuilder private func folderMenu(_ area: FamilyArea, rootId: String?) -> some View {
        if let rootId, store.mayRenameFolder(groupId, workspace: area.workspaceId), let name = area.name {
            Button("Rename", systemImage: "pencil") { renameFolder(area.workspaceId, rootId, name) }
        }
        if store.manages(groupId) {
            Button("Delete family folder", systemImage: "trash", role: .destructive) {
                store.askDeleteFolder(DeleteFolderAsk(groupId: groupId, workspaceId: area.workspaceId, name: area.name ?? "Family folder", family: name))
            }
        }
    }

    /* The web's Rename family folder: the name prefilled, Save; the store seals it again and says how it went. */
    private func renameFolder(_ workspaceId: String, _ rootId: String, _ name: String) {
        TextPrompt.present(
            title: "Rename family folder", message: nil, text: name, placeholder: "Name", action: "Save", selectStem: false,
            // Drive's checks, so a name the core would refuse is fixed in place rather than lost.
            validate: { Rename.problem($0, among: []) }
        ) { renamed in
            let clean = renamed.trimmingCharacters(in: .whitespaces)
            guard clean != name else { return }
            store.renameFamilyFolder(groupId, workspace: workspaceId, rootId: rootId, to: clean)
        }
    }

    private func folderRow(_ area: FamilyArea) -> some View {
        HStack(spacing: Alpine.Space.s3) {
            FolderGlyph().frame(width: Theme.mark, height: Theme.mark * 46 / 56).frame(width: Theme.mark, height: Theme.mark).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(area.name ?? "Family folder").font(Theme.Text.headline).foregroundStyle(Alpine.ink).lineLimit(1)
                if let line = area.line { Text(line).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted).lineLimit(2) }
            }
            Spacer(minLength: 0)
        }
        .frame(minHeight: Theme.row)
        .contentShape(Rectangle())
    }

    /* The organizer first, then everyone in the list's own order, as on the web. */
    private func organizerFirst(_ view: Accepted) -> [FamilyMember] {
        let organizers = view.members.filter { $0.roles.contains("billing") }
        return organizers + view.members.filter { !$0.roles.contains("billing") }
    }

    @ViewBuilder private func members(_ view: Accepted) -> some View {
        Section {
            // The member list this phone accepted says who is in the family and with what roles; route 3 gives the names.
            ForEach(organizerFirst(view)) { member in
                if member.userId.lowercased() == me {
                    memberRow(member, you: true).alignmentGuide(.listRowSeparatorLeading) { _ in Theme.mark + Alpine.Space.s3 }.itemRow()
                } else {
                    let standing = label(member, in: view)
                    let who = served(member.userId)
                    let ref = FamilyMemberRef(userId: member.userId, email: who?.email ?? "", name: who?.name ?? "Someone")
                    Menu {
                        Group {
                            Button {
                                // An account that changed, or a family check over keys that changed since: their own twelve words (6.10).
                                let personal = standing == .changed || (checkedWith?.lowercased() == member.userId.lowercased() && standing != .verified)
                                checking = MemberCheck(member: ref, personal: personal)
                            } label: {
                                Text(standing == .verified ? "Check again" : "Check it’s \(firstName(ref.name))")
                                // Said here only: on the row it read as a warning about somebody just invited.
                                if standing == .notVerified { Text("Not verified") }
                                Image(systemName: "checkmark.shield")
                            }
                            .disabled(ref.email.isEmpty)
                            // A manager's role changes (the web's MemberList menu): managing the family, and the handover.
                            if store.manages(groupId), who != nil {
                                if member.roles.contains("members") {
                                    Button("Stop them managing the family", systemImage: "person.badge.minus") {
                                        store.askRole(RoleAsk(groupId: groupId, member: ref, kind: .stop))
                                    }
                                } else {
                                    Button("Let them manage the family", systemImage: "person.badge.key") {
                                        store.askRole(RoleAsk(groupId: groupId, member: ref, kind: .manage))
                                    }
                                }
                                StandInItem(groupId: groupId, view: view, member: member, ref: ref) { id in
                                    served(id).map { FamilyMemberRef(userId: id, email: $0.email ?? "", name: $0.name) }
                                }
                                // Not while a handover is left half done: Finish handing over is the way on from there.
                                if view.members.contains(where: { $0.userId.lowercased() == me && $0.roles.contains("billing") }), !member.roles.contains("billing"),
                                   FamilySync.handoverToFinish(view, me: me) == nil {
                                    Button("Make them the organizer", systemImage: "creditcard") {
                                        store.askRole(RoleAsk(groupId: groupId, member: ref, kind: .organizer))
                                    }
                                }
                                // The app ends it by itself as a manager opens it: this is for one that got no answer.
                                if takesOver(member.userId) != nil, store.familyStopKeys[groupId] == .held {
                                    Button("Stop the takeover", systemImage: "hand.raised") { store.stopTakeover(groupId, member: ref) }
                                }
                                if let blocked = RemovalWords.blocker(member.userId, who: firstName(ref.name), members: named) {
                                    Section { Text(blocked) }
                                } else {
                                    Section {
                                        Button("Remove from family", systemImage: "person.crop.circle.badge.xmark", role: .destructive) {
                                            store.askRemove(RemovalSheet(groupId: groupId, member: ref, confirmed: member))
                                        }
                                    }
                                }
                            }
                        }.menuItems()
                    } label: {
                        memberRow(member, you: false)
                    }
                    // Read as the row is seen: a label of its own would keep "Account changed" from VoiceOver.
                    .disabled(store.roleChanges.busy != nil)
                    .alignmentGuide(.listRowSeparatorLeading) { _ in Theme.mark + Alpine.Space.s3 }
                    .itemRow()
                }
            }
        } header: {
            SectionTitle("Members")
        }
        // Both organizers after a handover's last step didn't land: the web's words, and Finish handing over.
        if store.manages(groupId), let other = FamilySync.handoverToFinish(view, me: me), let who = served(other) {
            Section {
                VStack(alignment: .leading, spacing: Alpine.Space.s2) {
                    Text("\(firstName(who.name)) is an organizer now, and so are you still.").font(Theme.Text.body).foregroundStyle(Alpine.ink)
                    Button("Finish handing over to \(firstName(who.name))") {
                        store.finishHandingOver(groupId, member: FamilyMemberRef(userId: who.userId, email: who.email ?? "", name: who.name))
                    }
                    .buttonStyle(PrimaryCapsuleStyle())
                    .disabled(store.roleChanges.busy != nil)
                }
                .padding(.vertical, Alpine.Space.s2)
                .alpineRow()
            }
        }
    }

    /* A member's label as the list on screen and the trust loaded now stand: none while it is read again (MemberLabels). */
    private func label(_ member: FamilyMember, in view: Accepted) -> MemberStanding? {
        memberStanding(member.userId, read: labels?.label(of: member, in: view, trust: store.trustGeneration), waiting: store.accountsChanged[groupId])
    }

    private func takesOver(_ userId: String) -> Date? {
        guard let takeover = store.familyDetails[groupId]?.takeover, takeover.userId.lowercased() == userId.lowercased() else { return nil }
        return takeover.ready
    }

    private func roleLine(_ member: FamilyMember) -> some View {
        HStack(spacing: Alpine.Space.s1) {
            Text(DriveStore.rolesLine(member.roles)).foregroundStyle(Alpine.inkMuted).lineLimit(1).fixedSize()
            if view?.standIn?.lowercased() == member.userId.lowercased() { WordBadge(text: "Stand-in") }
        }
    }

    private func memberRow(_ member: FamilyMember, you: Bool) -> some View {
        let served = served(member.userId)
        let name = served?.name ?? "Someone"
        return HStack(spacing: Alpine.Space.s3) {
            PersonAvatar(name: name, seed: member.userId)
            // The role at the row's end while the name fits beside it whole, else under it.
            ViewThatFits(in: .horizontal) {
                HStack(spacing: Alpine.Space.s2) {
                    about(you ? "\(name) (you)" : name, member, email: served?.email, you: you, whole: true)
                    roleLine(member)
                }
                VStack(alignment: .leading, spacing: 2) {
                    about(you ? "\(name) (you)" : name, member, email: served?.email, you: you, whole: false)
                    roleLine(member).font(Theme.Text.footnote)
                }
            }
            if !you { Image(systemName: "ellipsis").dynamicTypeSize(...DynamicTypeSize.xxxLarge).foregroundStyle(Alpine.inkMuted).accessibilityHidden(true) }
        }
        // A menu's label centres what wraps.
        .multilineTextAlignment(.leading)
        .padding(.vertical, Alpine.Space.s1)
        .frame(minHeight: Theme.row)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    /* Name, address, and what this phone's check says where it matters: Verified, or a warning. "Not verified" is in the menu. */
    private func about(_ name: String, _ member: FamilyMember, email: String?, you: Bool, whole: Bool) -> some View {
        let standing = view.flatMap { label(member, in: $0) }
        return VStack(alignment: .leading, spacing: 2) {
            Text(name).foregroundStyle(Alpine.ink).lineLimit(whole ? 1 : 3).fixedSize(horizontal: whole, vertical: false)
            if let email, !email.isEmpty {
                Text(email).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted).lineLimit(1).truncationMode(.middle)
                    .frame(idealWidth: 0, maxWidth: .infinity, alignment: .leading)
            }
            if let ready = takesOver(member.userId) {
                Text("Takes over on \(TakeoverTime.day(ready))").font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted)
            }
            if !you {
                if standing == .changed {
                    Text("Account changed").font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted)
                } else if standing == .verified {
                    VerifiedLabel(verified: true)
                } else if unread {
                    Text("Couldn’t check").font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/* The family's parts in the system's segmented control, each as wide as its words: in equal quarters "Plan and storage" was cut. */
private struct PartPicker: UIViewRepresentable {
    let parts: [FamilyPage.Part]
    @Binding var shown: FamilyPage.Part

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> UISegmentedControl {
        let control = UISegmentedControl()
        control.apportionsSegmentWidthsByContent = true
        control.addTarget(context.coordinator, action: #selector(Coordinator.changed), for: .valueChanged)
        return control
    }

    func updateUIView(_ control: UISegmentedControl, context: Context) {
        context.coordinator.picker = self
        if context.coordinator.drawn != parts {
            context.coordinator.drawn = parts
            control.removeAllSegments()
            for (index, part) in parts.enumerated() { control.insertSegment(withTitle: part.title, at: index, animated: false) }
        }
        let index = parts.firstIndex(of: shown) ?? UISegmentedControl.noSegment
        if control.selectedSegmentIndex != index { control.selectedSegmentIndex = index }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UISegmentedControl, context: Context) -> CGSize? {
        CGSize(width: proposal.width ?? uiView.intrinsicContentSize.width, height: uiView.intrinsicContentSize.height)
    }

    @MainActor final class Coordinator: NSObject {
        var picker: PartPicker
        var drawn: [FamilyPage.Part] = []
        init(_ picker: PartPicker) { self.picker = picker }

        @objc func changed(_ control: UISegmentedControl) {
            guard drawn.indices.contains(control.selectedSegmentIndex) else { return }
            picker.shown = drawn[control.selectedSegmentIndex]
        }
    }
}

/* What the family's member list and key are on this phone, to compare with someone else's: from the page's menu. */
private struct FamilyTechnicalSheet: View {
    @Environment(\.dismiss) private var dismiss
    let view: HushOSKit.FamilyView

    var body: some View {
        NavigationStack {
            List {
                Section {
                    SettingsRow(title: "Member list version", value: String(view.rosterVersion)).alpineRow()
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Member list digest").foregroundStyle(Alpine.ink)
                        Text(view.rosterDigest).font(.footnote.monospaced()).foregroundStyle(Alpine.inkMuted).textSelection(.enabled)
                    }
                    .alpineRow()
                    SettingsRow(title: "Family key version", value: String(view.groupKeyVersion)).alpineRow()
                    SettingsRow(title: "Family folders", value: String(view.areas.count)).alpineRow()
                }
            }
            .listStyle(.insetGrouped)
            .alpineGrouped()
            .navigationTitle("Technical details")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        .presentationDetents([.medium, .large])
    }
}

/*
 * Leave {family}? (the web's leave dialog): what leaving takes away, the plans an `ends-lapsed`
 * answer named, a refusal's words, and Leave family, which reads Leaving while route 20 is out.
 * Its state is the store's (LeaveDialog): a scene change keeps it, and nothing here closes or
 * sends again while a leave is in flight.
 */
struct LeaveFamilySheet: View {
    @Environment(DriveStore.self) private var store
    let name: String
    /* Route 3's members, when read: only a list naming one active member says leaving ends the family. */
    let members: [GroupDetail.Member]?

    var body: some View {
        let dialog = store.leaving
        let busy = dialog?.busy == true
        let refused = dialog?.asked.before != nil
        let ends = FamilyLeave.ends(members, refused: refused)
        VStack(alignment: .leading, spacing: Alpine.Space.s3) {
            Text("Leave \(name)?").font(Theme.Text.headline).foregroundStyle(Alpine.ink)
            Text(FamilyLeave.body(family: name, members: members, refused: refused, kept: dialog.map { Offline.keeps(family: $0.groupId) } ?? false)).font(Theme.Text.callout).foregroundStyle(Alpine.ink)
            // What was sent through links into its folders and isn't added yet goes with the last one in it.
            if ends { WaitingLossLine(loss: dialog?.asked.loss, after: dialog?.asked.before, families: true) { store.leaving?.asked.again() }.disabled(busy) }
            if let plans = dialog?.plans, !plans.isEmpty {
                Text(FamilyLapsedPlan.endsWhenYouLeave(family: name, plans: plans)).font(Theme.Text.callout).foregroundStyle(Alpine.ink)
            }
            if let error = dialog?.error {
                Text(error).font(Theme.Text.callout).foregroundStyle(Alpine.danger)
            }
            Spacer(minLength: 0)
            VStack(spacing: Alpine.Space.s2) {
                Button { store.confirmLeave(name: name) } label: { Text(busy ? "Leaving" : dialog?.asked.endsLinks == true ? "Turn off links and leave" : "Leave family").frame(maxWidth: .infinity) }
                    .buttonStyle(DangerCapsuleStyle())
                    .disabled(busy || (ends && dialog?.asked.loss == nil))
                Button { store.dismissLeave() } label: { Text("Cancel").frame(maxWidth: .infinity) }
                    .buttonStyle(SecondaryCapsuleStyle())
                    .disabled(busy)
            }
        }
        .padding(Alpine.Space.s4)
        .presentationDetents([.medium, .large])
        .interactiveDismissDisabled(busy)
        .task(id: ends ? dialog?.asked.tries : nil) {
            guard ends, let asking = store.leaving, asking.asked.loss == nil else { return }
            let loss = await store.waitingLoss(family: asking.groupId)
            if store.leaving?.groupId == asking.groupId { store.leaving?.asked.read(loss, try: asking.asked.tries) }
        }
    }
}

/* The filled capsule of an action that takes something away (Leave family). */
struct DangerCapsuleStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View { Capsule_(configuration: configuration) }

    private struct Capsule_: View {
        let configuration: Configuration
        @Environment(\.isEnabled) private var enabled

        var body: some View {
            configuration.label
                .foregroundStyle(enabled ? Alpine.onPrimary : Theme.offInk)
                .capsuleLabel(Theme.control)
                .background(enabled ? Alpine.danger.opacity(configuration.isPressed ? 0.85 : 1) : Theme.quiet, in: Capsule())
        }
    }
}
