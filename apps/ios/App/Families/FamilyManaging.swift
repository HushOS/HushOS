import HushOSKit
import SwiftUI

/*
 * A manager's side of joining on the family page (iOS 5a, Android's #265, the web's family
 * page): Invite someone (with Let them manage the family, signed into the invitation), Waiting to
 * join with Not now and Let them in (asked once, saying what their invitation gives), and
 * Invitations with Cancel invitation. Every decision is HushOSKit's (FamilyManage.swift); this keeps the lists,
 * dialogs and notices in the store and draws them. A list that doesn't load keeps its rows and
 * says why; an answer of an older load never lands; a 401 anywhere is the lost session.
 */

struct WaitingRow: Equatable {
    enum Busy: Equatable { case send, decline }
    var busy: Busy?
    var error: String?
    /* An earlier Let them in for them is kept for keys they had before: drop it first. The roles this one showed, checked again once it goes on. */
    var keptOther: [GroupRole]?
}

struct InviteAsk: Equatable {
    let groupId: String
    var email = ""
    /* Let them manage the family: the invitation's signed statement asks for `members`. */
    var manages = false
    var busy = false
    var error: String?
}

/*
 * Let them in, asked once for someone waiting (the web's Let them in dialog): what their
 * invitation's signed statement gives as this phone checks it. The dialog shows once the check
 * answered; Let them in is offered only after one that succeeded, and the admission is sent only if
 * it gives those same roles.
 */
struct LetInAsk: Identifiable, Equatable {
    enum Preview: Equatable {
        case checking
        /* The check couldn't be made (the inviter's keys didn't load): Try again, never Let them in. */
        case failed
        case ready([GroupRole])
    }

    let summary: GroupSummary
    let person: PendingPerson
    var preview: Preview = .checking
    var groupId: String { summary.id }
    var id: String { "\(summary.id)|\(person.userId.lowercased())" }
    var manages: Bool { if case .ready(let roles) = preview { roles.contains(.members) } else { false } }
}

/* A tapped "waiting to join" notice: whose Let them in opens once the family's waiting list is read (nil: whoever waited longest). */
struct LetInOpening: Equatable {
    let groupId: String
    let waiting: String?
}

/* New family folder on screen: the name as typed, while it is made, and its refusal. */
struct NewFolderAsk: Equatable {
    let groupId: String
    var name = ""
    var busy = false
    var error: String?
}

/* Delete family folder, asked once first (the web's DeleteFamilyFolderDialog). */
struct DeleteFolderAsk: Identifiable, Equatable {
    let groupId: String
    let workspaceId: String
    let name: String
    let family: String
    /* What was sent through links into it and isn't added yet, read as it was asked. */
    var loss: WaitingLoss = .nothing
    /* The server refused the last answer, for what came in since. */
    var after: AskedAgain?
    var id: String { "\(groupId)|\(workspaceId)" }
}

struct TurnDownAsk: Identifiable, Equatable {
    let groupId: String
    let family: String
    let person: PendingPerson
    var id: String { "\(groupId)|\(person.userId)" }
}

/* Let them in stopped at their changed account: resumed once the change is resolved (Continue, or checked); closing only closes. */
struct ManageChangeAsk: Identifiable {
    let change: AccountChange
    let summary: GroupSummary
    let person: PendingPerson
    /* The roles Let them in showed, checked again once it goes on. */
    let expected: [GroupRole]
    var id: AccountChange.ID { change.id }
}

/* A manager's role change of someone (the web's MemberList menu), and the handover's last step left half done. */
enum RoleKind: Equatable { case manage, stop, organizer, finish, standIn, noStandIn, askTakeover }

struct RoleAsk: Identifiable, Equatable {
    let groupId: String
    let member: FamilyMemberRef
    let kind: RoleKind
    /* Whom `standIn` replaces, as the question says. */
    var replaces: FamilyMemberRef?
    var id: String { "\(groupId)|\(member.userId.lowercased())|\(kind)" }
}

/* Remove from family on screen: who, their entry as the page showed it (all the removal is held to), and how far it is. */
struct RemovalSheet: Identifiable, Equatable {
    let groupId: String
    let member: FamilyMemberRef
    let confirmed: FamilyMember
    var run = RemovalRun()
    var id: String { "\(groupId)|\(member.userId.lowercased())" }
    var phase: RemovalRun.Phase { run.phase }
    var running: Bool { run.running }
}

struct CancelInvitationAsk: Identifiable, Equatable {
    let groupId: String
    let invitation: FamilyInvitation
    var id: String { invitation.id }
}

extension DriveStore {
    /* Whether this account manages the family (route 2's roles). */
    func manages(_ groupId: String) -> Bool {
        guard let summary = familyList?.first(where: { $0.id == groupId }) else { return false }
        return summary.state == "active" && summary.roles.contains("members")
    }

    /* How many people wait for this person to let them in: a manager's only, and never someone already in another family. */
    func waitingInFamily(_ groupId: String) -> Int {
        manages(groupId) ? (waitingToJoin[groupId] ?? []).filter { !$0.inFamily }.count : 0
    }

    static func waitingKey(_ groupId: String, _ userId: String) -> String { "\(groupId)|\(userId.lowercased())" }

    /*
     * The manager lists of a family: calls kept on this phone sent again first, as the session's
     * own work (leaving the page doesn't stop it; what each call let go of came to is kept on this
     * phone until said, and said until read), then who waits and the open invitations read again.
     */
    func loadManaged(_ summary: GroupSummary) async {
        let groupId = summary.id
        guard let session = beginSession() else { return }
        do {
            let names = memberNames(groupId)
            let resumed = try await inFamilyLanding(session, { sync in
                try await sync.resumeOutbox(groupId, names: names, handed: { to, end in await self.handed(to, end, summary: summary, session: session) })
            }, land: { result in await self.landResumed(summary, result, session: session) })
            guard let ends = resumed, !ends.values.contains(.wiped) else { return }
        } catch {
            // Said (or the session reported) as it landed.
            if endsSession(error) { return }
        }
        await reloadManaged(groupId, session: session)
    }

    /*
     * The page of a family this account doesn't manage: a take-over kept as its stand-in goes out again, as the session's own
     * work (leaving the page doesn't stop it), then removals it kept as a manager are let go of, and said.
     */
    func loadUnmanaged(_ summary: GroupSummary) async {
        guard let session = beginSession() else { return }
        await Task {
            var end: CallEnd?
            do {
                end = try await inFamily(session, { try await $0.resumeTakeover(summary) }) ?? nil
            } catch {
                guard current(session) else { return }
                if endsSession(error) { return report(error) }
            }
            _ = try? await inFamily(session) { try await $0.letGoOfRemovals(summary) }
            await sayKeptEnds(session)
            // Who manages is the list's word: a manager's work (loadManaged) begins once it says so, never before.
            switch end {
            case nil, .pending?: break
            default: if current(session) { await readTakeoverAgain(summary.id) }
            }
        }.value
    }

    /* A pin Let them in made or moved, for the session it began in: signers and shares loaded again, as Contacts does. */
    private func trustMovedByLetIn(_ session: Session) {
        guard current(session) else { return }
        Task { await refreshSigners(); await refreshMounts() }
    }

    /* What a dropped kept call came to, for the session it began in: a refusal, or an admission overtaken, waits until it is read. */
    private func handOver(_ end: CallEnd, route: ChainRoute?, groupId: String, session: Session) {
        guard current(session) else { return }
        let named = { (userId: String) -> String? in
            let id = userId.lowercased()
            let name = self.waitingToJoin[groupId]?.first { $0.userId.lowercased() == id }?.name
                ?? self.familyDetails[groupId]?.members.first { $0.userId.lowercased() == id }?.name
            return name.map { HushOS.firstName($0) }
        }
        let family: String = familyNames[groupId] ?? familyList?.first(where: { $0.id == groupId })?.name ?? "The family"
        if let words = ManageWords.resumed(end, route: route, family: family, name: named) {
            manageNotices.untilRead(words)
        }
    }

    /* First names by user id, for sentences about members and those waiting (whoever else holds billing). */
    func memberNames(_ groupId: String) -> [String: String] {
        var out: [String: String] = [:]
        for member in familyDetails[groupId]?.members ?? [] { out[member.userId.lowercased()] = HushOS.firstName(member.name) }
        for person in waitingToJoin[groupId] ?? [] where out[person.userId.lowercased()] == nil { out[person.userId.lowercased()] = HushOS.firstName(person.name) }
        return out
    }

    /* A handover the resume finished (or tried to): said as Make them the organizer's own outcome, the family read again. */
    private func handed(_ to: String, _ end: RoleEnd, summary: GroupSummary, session: Session) async {
        guard current(session) else { return }
        let who = memberNames(summary.id)[to.lowercased()] ?? "They"
        sayRole(end, kind: .organizer, who: who)
        await refreshFamily(summary, session: session)
    }

    /*
     * What kept calls let go of came to (the resume's, the staging gate's), said as the resume says
     * them, then let go of: only by the session that looked and is still current, so ends a reset
     * came between stay kept on this phone for the next look (said twice at worst, never lost).
     */
    func sayKeptEnds(_ session: Session) async {
        guard current(session), let ends = try? await inFamily(session, { try await $0.keptEnds() }), !ends.isEmpty, current(session) else { return }
        for kept in ends {
            if let words = kept.cleared { manageNotices.untilRead(words) } else { handOver(kept.end, route: kept.route, groupId: kept.groupId, session: session) }
        }
        _ = try? await inFamily(session, { try await $0.dropKeptEnds(ends) })
    }

    // MARK: Roles

    /*
     * A member's role change from their row, confirmed once (RoleConfirm). No role waits for a check
     * of their words (the manager rule was dropped 2026-12-01): Check it's {first} stays in the menu.
     */
    func askRole(_ ask: RoleAsk) {
        guard roleChanges.busy == nil else { return }
        roleAsk = ask
    }

    /* Finish handing over to {first}: the step the person already asked for, asked again to confirm. */
    func finishHandingOver(_ groupId: String, member: FamilyMemberRef) {
        guard roleChanges.busy == nil else { return }
        roleAsk = RoleAsk(groupId: groupId, member: member, kind: .finish)
    }

    /*
     * The confirmed change, as the session's own work: said once it lands, kept on this phone when no
     * answer came; an ended session's answer lands nothing. The family is read again after anything
     * short of a landing too: part of a handover may have landed (billing given before its last step).
     */
    func confirmRole(_ ask: RoleAsk) {
        roleAsk = nil
        guard roleChanges.busy == nil, let summary = familyList?.first(where: { $0.id == ask.groupId }), let session = beginSession() else { return }
        if ask.kind == .askTakeover { return askTakeover(ask, summary, session) }
        _ = managedLoads.begin(ask.groupId)
        let who = HushOS.firstName(ask.member.name)
        let names = memberNames(ask.groupId)
        let person = ask.member.userId
        guard let token = roleChanges.begin(person) else { return }
        Task {
            // Its own session's only: a reset meanwhile already let the page go on (RoleChanges).
            defer { roleChanges.end(token) }
            var answer: Answered<RoleEnd>?
            var failure: Error?
            do {
                answer = try await familyChange(session, of: summary.id, { sync -> RoleEnd in
                    switch ask.kind {
                    case .manage: return try await sync.changeRole(summary, userId: person, first: who, change: .grant)
                    case .stop: return try await sync.changeRole(summary, userId: person, first: who, change: .take)
                    case .organizer: return try await sync.handOver(summary, to: person, first: who, names: names)
                    case .finish: return try await sync.finishHandingOver(summary, to: person, first: who, names: names)
                    case .standIn: return try await sync.changeStandIn(summary, .name(person, replaces: ask.replaces?.userId), names: names)
                    case .noStandIn: return try await sync.changeStandIn(summary, .stop(person), names: names)
                    // Never here (askTakeover).
                    case .askTakeover: return .landed
                    }
                })
            } catch {
                failure = error
            }
            // What the gate's kept calls came to, before this one's own words, answered or thrown (kept until said).
            await sayKeptEnds(session)
            guard current(session) else { return }
            if let failure {
                if endsSession(failure) {
                    report(failure)
                    return
                }
                notify("Couldn’t change that. \(FamilyWords.error(failure))")
                await refreshFamily(summary, session: session)
                return
            }
            guard case .answered(let end)? = answer else { return }
            sayRole(end, kind: ask.kind, who: who)
            if end == .wiped { await refreshFamilies(force: true, session: session); return }
            await refreshFamily(summary, session: session)
        }
    }

    /* A role change's outcome in its words (Android #276's). */
    private func sayRole(_ end: RoleEnd, kind: RoleKind, who: String) {
        switch end {
        case .landed:
            switch kind {
            case .manage: notify("\(who) can manage the family")
            case .stop: notify("\(who) no longer manages the family")
            case .organizer, .finish: notify("\(who) is the organizer")
            case .standIn: notify("\(who) is the stand-in")
            case .noStandIn: notify("\(who) is no longer the stand-in")
            case .askTakeover: break
            }
        case .pending(let reason): notify("Saved on this device. \(reason)")
        case .refused(let words), .waiting(let words): notify("Couldn’t change that. \(words)")
        case .wiped: break
        }
    }

    /* Whether the menu offers it, for the take-over the page shows: the same answer as the app's own stop goes by (Here). */
    func noteStopKeys(_ groupId: String, session: Session? = nil) async {
        guard let session = session ?? beginSession() else { return }
        let shownAs = familyGenerations.current(groupId)
        let keys = familyDetails[groupId]?.takeover == nil ? nil : try? await inFamily(session, { await $0.ownKeys(groupId) })
        // A later check of the family says it for itself.
        if current(session), familyGenerations.current(groupId) == shownAs { familyStopKeys[groupId] = keys }
    }

    /* A stand-in's takeover ended by hand, in one tap: it takes nothing from anybody. The family is read again whatever came of it. */
    func stopTakeover(_ groupId: String, member: FamilyMemberRef) {
        guard let session = beginSession(), let token = roleChanges.begin(member.userId) else { return }
        Task {
            defer { roleChanges.end(token) }
            do {
                let stopped = try await inFamily(session, { try await $0.stopTakeover(groupId) })
                guard current(session) else { return }
                // One's own, taken back: the row says so.
                if stopped == true, member.userId.lowercased() != session.owner.api.session.userId.lowercased() { notify("\(HushOS.firstName(member.name))’s takeover was stopped") }
            } catch {
                guard current(session) else { return }
                if endsSession(error) { return report(error) }
                notify("Couldn’t stop that. \(FamilyWords.error(error))")
            }
            await readTakeoverAgain(groupId)
        }
    }

    // MARK: Remove from family

    func askRemove(_ sheet: RemovalSheet) {
        guard roleChanges.busy == nil, removing?.running != true else { return }
        removing = sheet
    }

    /* Try again after one that failed: part of it may have been made, so it's confirmed once more, over their entry as it is now. */
    func askRemoveAgain() {
        guard let sheet = removing, !sheet.running else { return }
        var now: FamilyMember?
        if case .accepted(let view)? = familyStates[sheet.groupId] { now = view.members.first { $0.userId.lowercased() == sheet.member.userId.lowercased() } }
        removing = RemovalSheet(groupId: sheet.groupId, member: sheet.member, confirmed: now ?? sheet.confirmed)
    }

    /* Closed, never while it runs. What a call it sent has still to say is said now: nothing shows over the sheet. */
    func dismissRemove() {
        guard let sheet = removing, !sheet.running else { return }
        removing = nil
        if sheet.phase == .asking { return }
        guard let session = beginSession() else { return }
        Task { await sayKeptEnds(session) }
    }

    /*
     * The removal, as the session's own work: each step shown as it starts, plans it would end asked about first, and what it
     * came to stays on the sheet until closed. `demote` takes managing the family from them first.
     */
    func removeMember(demote: Bool, endsLapsed: [String] = [], carried: KeptRemoval? = nil) {
        guard let sheet = removing, !sheet.running, roleChanges.busy == nil,
              let summary = familyList?.first(where: { $0.id == sheet.groupId }), let session = beginSession(),
              let token = roleChanges.begin(sheet.member.userId) else { return }
        _ = managedLoads.begin(sheet.groupId)
        removing?.run.begin(demote: demote)
        let who = HushOS.firstName(sheet.member.name)
        Task {
            // Ended below, before the sheet offers what comes next; here for a session replaced meanwhile.
            defer { roleChanges.end(token) }
            var end = RemovalEnd.failed("Something went wrong. Try again in a moment.")
            var lost: Error?
            do {
                let answer = try await familyChange(session, of: summary.id) { sync in
                    try await sync.removeMember(summary, sheet.confirmed, first: who, demoteFirst: demote, endsLapsed: endsLapsed, carried: carried) { step in
                        Task { @MainActor in self.removalReached(step, of: sheet.id, session: session) }
                    }
                }
                if case .answered(let answered) = answer { end = answered }
            } catch {
                if endsSession(error) { lost = error }
                end = .failed(FamilyWords.error(error))
                let stopped = try? await familyAnswer(session) { await $0.removalStopped(summary.id, userId: sheet.member.userId, family: summary.name, error) }
                if case .answered(let said)? = stopped { end = said }
            }
            guard current(session) else { return }
            removing?.run.ended(end, who: who, family: summary.name, token, in: &roleChanges)
            // The session is asked about then, and may well stand: the sheet was let go of first.
            if let lost {
                report(lost)
                return
            }
            // Read again whatever refresh is under way: one from before the sheet's last press never stands for what this one did.
            if end == .wiped { await refreshFamilies(force: true, session: session) } else { await readAgain(summary, session: session) }
        }
    }

    private func removalReached(_ step: RemovalStep, of id: RemovalSheet.ID, session: Session) {
        guard current(session), removing?.id == id else { return }
        removing?.run.reached(step)
    }

    /* A resume's end, the session's: the family checked again after a call landed or was overtaken; a failure said. */
    private func landResumed(_ summary: GroupSummary, _ result: Result<[String: CallEnd], Error>, session: Session) async {
        // What the calls it let go of came to, first, whether or not it then failed.
        await sayKeptEnds(session)
        guard current(session) else { return }
        switch result {
        case .success(let ends):
            if !ends.values.contains(.wiped), ends.values.contains(where: { $0 == .landed || $0 == .stale }) { await refreshFamily(summary, session: session) }
        case .failure(let error):
            if endsSession(error) {
                report(error)
            } else if !FamilySync.transient(error) {
                notify(FamilyWords.error(error))
            }
        }
    }

    /* A manager's action of `session` against its family sync: dropped when the session ended or changed, never success. */
    func familyAnswer<T: Sendable>(_ session: Session, _ work: @escaping @Sendable (FamilySync) async throws -> T) async throws -> Answered<T> {
        try await sessionGate.answer(session) { vault -> T? in
            guard let families = FamilySync.shared(for: vault) else { return nil }
            return try await work(families)
        }
    }

    /* The same for a change of a family's: whoever it found that only Continue takes in is on the page before its answer is said. */
    func familyChange<T: Sendable>(_ session: Session, of groupId: String, _ work: @Sendable @escaping (FamilySync) async throws -> T) async throws -> Answered<T> {
        do {
            let answer = try await familyAnswer(session, work)
            await offerContinue(groupId, session)
            return current(session) ? answer : .dropped
        } catch {
            await offerContinue(groupId, session)
            guard current(session) else { return .dropped }
            throw error
        }
    }

    /* Who waits and the open invitations, read again; an answer of a load begun before the last one is dropped. */
    func reloadManaged(_ groupId: String, session begun: Session? = nil) async {
        let load = managedLoads.begin(groupId)
        guard let session = begun ?? beginSession() else { return }
        var failures: [Error] = []
        var people: [PendingPerson]?
        var invitations: [FamilyInvitation]?
        let read = managedLoads.beginRead(groupId)
        do { people = try await inFamily(session, { try await $0.waitingToJoin(groupId) }) } catch { failures.append(error) }
        do { invitations = try await inFamily(session, { try await $0.openInvitations(groupId) }) } catch { failures.append(error) }
        guard current(session), managedLoads.admits(groupId, load) else { return }
        if let ended = failures.first(where: { endsSession($0) }) {
            report(ended)
            return
        }
        if let people {
            if managedLoads.lands(groupId, read: read) { waitingToJoin[groupId] = people }
            openLetIn(from: waitingToJoin[groupId] ?? people, groupId: groupId)
        }
        if let invitations { familyInvitations[groupId] = invitations }
        // A list that didn't load keeps its rows and says why; the next one that loads clears it.
        managedErrors[groupId] = failures.first.map { FamilyWords.error($0) }
    }

    /*
     * Who waits, read for the count in Files: a load of the lists, or a change to them, begun since is newer and wins, and
     * a failure says nothing (the page that shows who they are reads them itself, and says why when it can't).
     */
    func countWaiting(_ groupId: String) async {
        guard let session = beginSession() else { return }
        let since = managedLoads.current(groupId)
        let read = managedLoads.beginRead(groupId)
        do {
            guard let people = try await inFamily(session, { try await $0.waitingToJoin(groupId) }),
                  current(session), managedLoads.current(groupId) == since, managedLoads.lands(groupId, read: read) else { return }
            waitingToJoin[groupId] = people
        } catch {
            if current(session), endsSession(error) { report(error) }
        }
    }

    /* Pull to refresh: the families checked again, and the manager lists read again. */
    func refreshManagedPage(_ groupId: String) async {
        guard let session = beginSession() else { return }
        await refreshFamilies(force: true, session: session)
        guard current(session) else { return }
        if manages(groupId), let summary = familyList?.first(where: { $0.id == groupId }) { await loadManaged(summary) }
    }

    func letIn(_ summary: GroupSummary, _ person: PendingPerson, expected: [GroupRole], dropKept: Bool = false) {
        let key = Self.waitingKey(summary.id, person.userId)
        guard waitingRows[key]?.busy == nil else { return }
        guard let session = beginSession() else { return }
        _ = managedLoads.begin(summary.id)
        waitingRows[key, default: WaitingRow()].busy = .send
        waitingRows[key]?.error = nil
        let first = HushOS.firstName(person.name)
        Task {
            defer { if current(session) { waitingRows[key]?.busy = nil } }
            var answer: Answered<LetIn>?
            var failure: Error?
            do {
                if dropKept {
                    guard case .answered = try await familyAnswer(session, { try await $0.dropKeptAdmission(summary.id, userId: person.userId) }) else { return }
                    waitingRows[key]?.keptOther = nil
                }
                // Pinning them may have moved trust: what they and anyone else signed is judged again, as after Contacts' add.
                let trustMoved: @Sendable () async -> Void = { await self.trustMovedByLetIn(session) }
                answer = try await familyAnswer(session, { try await $0.letIn(summary, person, expected: expected, trustMoved: trustMoved) })
            } catch {
                failure = error
            }
            // What the gate's kept calls came to, before this one's own words, answered or thrown (kept until said).
            await sayKeptEnds(session)
            guard current(session) else { return }
            if let failure {
                if endsSession(failure) {
                    report(failure)
                    return
                }
                waitingRows[key]?.error = FamilyWords.error(failure)
                return
            }
            guard case .answered(let outcome)? = answer else { return }
            if outcome != .landed, let words = ManageWords.letIn(outcome, first: first, family: summary.name) { notify(words) }
            switch outcome {
            case .landed:
                await reloadManaged(summary.id, session: session)
                guard current(session) else { return }
                await refreshFamily(summary, session: session)
                guard current(session) else { return }
                // Whether they manage it, as the member list this phone accepted after the admission says.
                var manages = false
                if case .accepted(let view)? = familyStates[summary.id] {
                    manages = view.members.first { $0.userId.lowercased() == person.userId.lowercased() }?.roles.contains("members") == true
                }
                if let words = ManageWords.letIn(outcome, first: first, family: summary.name, manages: manages) { notify(words) }
            case .pending:
                break
            case .refused(let words):
                waitingRows[key]?.error = words
            case .changed(let change):
                manageChange = ManageChangeAsk(change: change, summary: summary, person: person, expected: expected)
            case .keptOther:
                waitingRows[key]?.keptOther = expected
            case .wiped:
                await refreshFamilies(force: true, session: session)
            }
        }
    }

    func turnDown(_ ask: TurnDownAsk) {
        let key = Self.waitingKey(ask.groupId, ask.person.userId)
        guard waitingRows[key]?.busy == nil, let session = beginSession() else { return }
        _ = managedLoads.begin(ask.groupId)
        waitingRows[key, default: WaitingRow()].busy = .decline
        waitingRows[key]?.error = nil
        Task {
            do {
                // Dropped (the session ended or changed): nothing was turned down as far as this screen knows.
                guard case .answered = try await familyAnswer(session, { try await $0.turnDown(ask.groupId, userId: ask.person.userId) }) else {
                    if current(session) { waitingRows[key]?.busy = nil }
                    return
                }
                waitingRows[key] = nil
                waitingToJoin[ask.groupId]?.removeAll { $0.userId == ask.person.userId }
                notify("\(HushOS.firstName(ask.person.name)) won’t join \(ask.family). You can invite them again.")
                await reloadManaged(ask.groupId, session: session)
            } catch {
                guard current(session) else { return }
                if endsSession(error) {
                    waitingRows[key] = nil
                    report(error)
                    return
                }
                waitingRows[key]?.busy = nil
                waitingRows[key]?.error = FamilyWords.error(error)
            }
        }
    }

    func cancelInvitation(_ ask: CancelInvitationAsk) {
        guard let session = beginSession() else { return }
        _ = managedLoads.begin(ask.groupId)
        Task {
            do {
                guard case .answered = try await familyAnswer(session, { try await $0.cancelInvitation(ask.groupId, invitationId: ask.invitation.id) }) else { return }
                notify(ask.invitation.email.isEmpty ? "Invitation cancelled" : "Invitation to \(ask.invitation.email) cancelled")
            } catch {
                guard current(session) else { return }
                if endsSession(error) {
                    report(error)
                    return
                }
                notify("Couldn’t cancel it. \(FamilyWords.error(error))")
            }
            await reloadManaged(ask.groupId, session: session)
        }
    }

    func askNewFolder(_ groupId: String) {
        guard creatingFolder?.busy != true else { return }
        creatingFolder = NewFolderAsk(groupId: groupId)
    }

    func dismissNewFolder() {
        guard creatingFolder?.busy != true else { return }
        creatingFolder = nil
    }

    func typeNewFolder(_ text: String) {
        // A field given the focus back writes the same text again: only a change clears what was refused. By its bytes: a name
        // is counted by its scalars, and == takes a letter and its accent, joined or not, for the same.
        guard let ask = creatingFolder, !ask.busy, !ask.name.utf8.elementsEqual(text.utf8) else { return }
        creatingFolder?.name = text
        creatingFolder?.error = nil
    }

    /*
     * New family folder, as the session's own work: said once it lands, its refusal kept on the
     * sheet, kept on this phone when no answer came; an ended session's answer lands nothing.
     */
    func createFamilyFolder() {
        guard var ask = creatingFolder, !ask.busy else { return }
        // Checked by HushOSKit before anything is read or signed (the core's check_name); its refusal lands below.
        let name = ask.name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, let summary = familyList?.first(where: { $0.id == ask.groupId }), let session = beginSession() else { return }
        ask.busy = true
        ask.error = nil
        creatingFolder = ask
        Task {
            do {
                let answer = try await familyChange(session, of: summary.id, { try await $0.createFolder(summary, name: name) })
                // What the gate's kept calls came to, before this one's own words.
                await sayKeptEnds(session)
                guard current(session), case .answered(let end) = answer else {
                    if current(session) { creatingFolder?.busy = false }
                    return
                }
                switch end {
                case .landed:
                    creatingFolder = nil
                    notify("“\(name)” is ready.")
                    await refreshFamily(summary, session: session)
                case .pending:
                    // Kept and sent again by itself: never "retry", which would make a second folder.
                    creatingFolder = nil
                    notify("“\(name)” is saved here, and HushOS sends it by itself.")
                case .refused(let words):
                    creatingFolder?.busy = false
                    creatingFolder?.error = words
                // Only said of a deletion.
                case .filesWaiting: creatingFolder?.busy = false
                case .wiped:
                    creatingFolder = nil
                    await refreshFamilies(force: true, session: session)
                }
            } catch {
                await sayKeptEnds(session)
                guard current(session) else { return }
                if endsSession(error) {
                    creatingFolder = nil
                    report(error)
                    return
                }
                creatingFolder?.busy = false
                creatingFolder?.error = FamilyWords.error(error)
            }
        }
    }

    /*
     * Rename on a family folder's row, for a manager: its top folder's record sealed again through the
     * vault, judged by the family's member list as any record in it; the server lets only those who
     * manage the family do it. The family is read again so the row shows the new name.
     */
    func renameFamilyFolder(_ groupId: String, workspace: String, rootId: String, to name: String) {
        guard let summary = familyList?.first(where: { $0.id == groupId }) else { return }
        guard mayRenameFolder(groupId, workspace: workspace) else {
            notify("Couldn’t rename it. This folder can’t be changed here now.")
            return
        }
        guard let session = beginSession() else { return }
        Task {
            do {
                // Against the session it was asked in: dropped (nil) if that session ended meanwhile.
                guard try await inSession(session, { vault in _ = try await vault.rename(rootId, to: name) }) != nil,
                      current(session) else { return }
                notify("Renamed to \(name)")
                await refreshFamily(summary, session: session)
            } catch {
                guard current(session) else { return }
                if endsSession(error) {
                    report(error)
                    return
                }
                notify("Couldn’t rename it. \(FamilyWords.error(error))")
            }
        }
    }

    /*
     * Rename family (route 4), for a manager: the server lets only those who manage it, and refuses an empty or overlong
     * name in its own words. The families are read again so every place shows the new name.
     */
    func renameFamily(_ groupId: String, to name: String) {
        guard let session = beginSession() else { return }
        Task {
            do {
                guard case .answered = try await familyAnswer(session, { try await $0.renameFamily(groupId, to: name) }) else { return }
                guard current(session) else { return }
                notify("Renamed to \(name)")
                await refreshFamilies(force: true, session: session)
            } catch {
                guard current(session) else { return }
                if endsSession(error) {
                    report(error)
                    return
                }
                notify("Couldn’t rename it. \(FamilyWords.error(error))")
            }
        }
    }

    /*
     * Delete family folder, as the session's own work: said once it lands, kept on this phone when no answer came, its
     * refusal said; the family is read again so the row goes. Refused for files that came in through links since, `asking` puts
     * the question again, or can't.
     */
    func deleteFamilyFolder(_ ask: DeleteFolderAsk, asking: @escaping (DeleteFolderAsk) -> Bool) {
        guard let summary = familyList?.first(where: { $0.id == ask.groupId }), let session = beginSession() else { return }
        Task {
            do {
                let answer = try await familyChange(session, of: summary.id, { try await $0.deleteFolder(summary, workspaceId: ask.workspaceId, waiting: ask.loss.told) })
                // What the gate's kept calls came to, before this one's own words.
                await sayKeptEnds(session)
                guard current(session), case .answered(let end) = answer else { return }
                switch end {
                case .landed:
                    notify("“\(ask.name)” is deleted")
                    await refreshFamily(summary, session: session)
                case .pending(let words):
                    notify("Saved on this phone. \(words)")
                case .refused(let words):
                    notify("Couldn’t delete “\(ask.name)”. \(words)")
                case .filesWaiting(let refusal):
                    var again = ask
                    (again.loss, again.after) = (.of(refusal.waiting), AskedAgain(refusal, told: ask.loss.told))
                    if !asking(again) { notify("Couldn’t delete “\(ask.name)”. \(AddLinkWords.moreCame)") }
                case .wiped:
                    await refreshFamilies(force: true, session: session)
                }
            } catch {
                await sayKeptEnds(session)
                guard current(session) else { return }
                if endsSession(error) {
                    report(error)
                    return
                }
                notify("Couldn’t delete “\(ask.name)”. \(FamilyWords.error(error))")
            }
        }
    }

    /*
     * Let them in on a waiting person's row: the dialog, once this phone has checked what their
     * invitation gives. A check that couldn't be made says so, with Try again, and offers no Let them in.
     */
    func askLetIn(_ summary: GroupSummary, _ person: PendingPerson) {
        guard !person.inFamily, waitingRows[Self.waitingKey(summary.id, person.userId)]?.busy == nil, let session = beginSession() else { return }
        let ask = LetInAsk(summary: summary, person: person)
        lettingIn = ask
        Task {
            var preview = LetInAsk.Preview.failed
            do {
                if let roles = try await inFamily(session, { try await $0.invitedRoles(summary.id, person) }) { preview = .ready(roles) }
            } catch {
                if current(session), endsSession(error) {
                    lettingIn = nil
                    report(error)
                    return
                }
            }
            guard current(session), lettingIn?.id == ask.id, lettingIn?.preview == .checking else { return }
            lettingIn?.preview = preview
        }
    }

    /* Try again after a check that couldn't be made: asked afresh once the dialog has gone. */
    func retryLetIn(_ ask: LetInAsk) {
        Task { askLetIn(ask.summary, ask.person) }
    }

    /* Let them in, from the dialog: sent only if the admission gives what the dialog showed. */
    func confirmLetIn(_ ask: LetInAsk) {
        lettingIn = nil
        guard case .ready(let roles) = ask.preview else { return }
        letIn(ask.summary, ask.person, expected: roles)
    }

    /*
     * A tapped "waiting to join" notice: the page of the family this account is in, and Let them in
     * for whoever it names once its waiting list is read, only when the notice is about that family
     * (FamilySync.waitingLanding). Families are read first after a cold start.
     */
    func openLetIn(_ groupId: String, waiting: String?) {
        Task {
            if familyList == nil { await refreshFamilies() }
            switch FamilySync.waitingLanding(groupId, families: familyList ?? []) {
            case .letIn(let id):
                letInOpening = LetInOpening(groupId: id, waiting: waiting)
                familyToOpen = .people(id)
                // The page may be on screen already, its list read: read again, so the ask is answered either way.
                if manages(id) { await reloadManaged(id) }
            case .family(let id):
                familyToOpen = .people(id)
            case .account:
                break
            }
        }
    }

    /* A tapped notice about a family's stand-in: its page, or, no longer in that family, the account's own (as openLetIn). */
    func openFamilyPage(_ groupId: String) {
        Task {
            if familyList == nil { await refreshFamilies() }
            switch FamilySync.waitingLanding(groupId, families: familyList ?? []) {
            case .letIn(let id), .family(let id): familyToOpen = .people(id)
            case .account: break
            }
        }
    }

    /* The waiting list just read answers a notice's ask once: their Let them in, or (gone meanwhile) the page as it is. */
    private func openLetIn(from people: [PendingPerson], groupId: String) {
        guard let opening = letInOpening, opening.groupId == groupId else { return }
        letInOpening = nil
        guard let person = FamilySync.letInTarget(people, waiting: opening.waiting),
              let summary = familyList?.first(where: { $0.id == groupId }) else { return }
        askLetIn(summary, person)
    }

    func askInvite(_ groupId: String) {
        guard inviting?.busy != true else { return }
        inviting = InviteAsk(groupId: groupId)
    }

    func dismissInvite() {
        guard inviting?.busy != true else { return }
        inviting = nil
    }

    func typeInvite(_ text: String) {
        guard let ask = inviting, !ask.busy, !ask.email.utf8.elementsEqual(text.utf8) else { return }
        inviting?.email = text
        inviting?.error = nil
    }

    func inviteManages(_ on: Bool) {
        guard inviting?.busy == false else { return }
        inviting?.manages = on
    }

    func sendInvite() {
        guard var ask = inviting, !ask.busy else { return }
        let address = ask.email.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !address.isEmpty, let summary = familyList?.first(where: { $0.id == ask.groupId }), let session = beginSession() else { return }
        ask.busy = true
        ask.error = nil
        inviting = ask
        let groupId = ask.groupId
        let manages = ask.manages
        _ = managedLoads.begin(groupId)
        Task {
            do {
                // Dropped (the session ended or changed): never "sent"; the sheet stays as typed, or went with the session.
                guard case .answered = try await familyChange(session, of: summary.id, { try await $0.invite(summary, email: address, manages: manages) }) else {
                    if current(session) { inviting?.busy = false }
                    return
                }
                inviting = nil
                notify("Invitation sent to \(address)")
                await reloadManaged(groupId, session: session)
            } catch {
                guard current(session) else { return }
                if endsSession(error) {
                    inviting = nil
                    report(error)
                    return
                }
                inviting?.busy = false
                inviting?.error = ManageWords.invite(error)
            }
        }
    }
}

/* The manager's sections on the family page, above Members: invite, why a list didn't load, who waits. */
struct FamilyManageSections: View {
    @Environment(DriveStore.self) private var store
    let summary: GroupSummary

    private var groupId: String { summary.id }

    var body: some View {
        if let error = store.managedErrors[groupId] {
            Section {
                Text(error).font(Theme.Text.callout).foregroundStyle(Alpine.danger).alpineRow()
                Button("Try again") { Task { await store.loadManaged(summary) } }.foregroundStyle(Alpine.primary).alpineRow()
            }
        }
        if let waiting = store.waitingToJoin[groupId], !waiting.isEmpty {
            Section {
                ForEach(waiting) { person in waitingRow(person) }
            } header: {
                SectionTitle("Waiting to join")
            }
        }
    }

    @ViewBuilder private func waitingRow(_ person: PendingPerson) -> some View {
        let row = store.waitingRows[DriveStore.waitingKey(groupId, person.userId)] ?? WaitingRow()
        let first = firstName(person.name)
        VStack(alignment: .leading, spacing: Alpine.Space.s3) {
            HStack(spacing: Alpine.Space.s3) {
                PersonAvatar(name: person.name, seed: person.userId)
                VStack(alignment: .leading, spacing: 2) {
                    Text(person.name).font(Theme.Text.body).foregroundStyle(Alpine.ink)
                    Text(person.email).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted).lineLimit(1).truncationMode(.middle)
                    if person.inFamily { Text("Already in a family").font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted) }
                }
            }
            .accessibilityElement(children: .combine)
            if !person.inFamily {
                if let shown = row.keptOther {
                    VStack(alignment: .leading, spacing: Alpine.Space.s2) {
                        Text("\(first)’s account changed before this was sent. Drop it and let \(first) in again.")
                            .font(Theme.Text.callout).foregroundStyle(Alpine.ink)
                        Button { store.letIn(summary, person, expected: shown, dropKept: true) } label: { Text("Drop it and let them in").frame(maxWidth: .infinity) }
                            .buttonStyle(SecondaryCapsuleStyle()).disabled(row.busy != nil)
                    }
                    .padding(Alpine.Space.s3)
                    .background(Alpine.warningSoft, in: RoundedRectangle(cornerRadius: 10))
                }
                // Side by side while both fit whole, else one over the other (the largest text sizes).
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: Alpine.Space.s2) { answers(person, row) }
                    VStack(spacing: Alpine.Space.s2) { answers(person, row) }
                }
            }
            if let error = row.error { Text(error).font(Theme.Text.callout).foregroundStyle(Alpine.danger) }
        }
        .padding(.vertical, Alpine.Space.s1)
        .alpineRow()
    }

    /* Not now and Let them in, each as wide as the other. */
    @ViewBuilder private func answers(_ person: PendingPerson, _ row: WaitingRow) -> some View {
        Button { store.turningDown = TurnDownAsk(groupId: groupId, family: summary.name, person: person) } label: {
            Text(row.busy == .decline ? "Turning down" : "Not now").frame(maxWidth: .infinity)
        }
        .buttonStyle(SecondaryCapsuleStyle()).disabled(row.busy != nil)
        Button { store.askLetIn(summary, person) } label: { Text(row.busy == .send ? "Letting them in" : "Let them in").frame(maxWidth: .infinity) }
            .buttonStyle(PrimaryCapsuleStyle()).disabled(row.busy != nil || row.keptOther != nil)
    }
}

/* The open invitations, below Members. */
struct FamilyInvitationsSection: View {
    @Environment(DriveStore.self) private var store
    let groupId: String

    var body: some View {
        if let invitations = store.familyInvitations[groupId], !invitations.isEmpty {
            Section {
                ForEach(invitations) { invitation in
                    let email = invitation.email.isEmpty ? "Someone invited" : invitation.email
                    HStack(spacing: Alpine.Space.s1) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(email).font(Theme.Text.body).foregroundStyle(Alpine.ink).lineLimit(1).truncationMode(.middle)
                            if let until = Self.until(invitation.expiresAt) {
                                Text("Open until \(until)").font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted)
                            }
                        }
                        .accessibilityElement(children: .combine)
                        Spacer(minLength: Alpine.Space.s2)
                        Menu {
                            Section("Invited by \(Self.inviter(invitation, among: store.familyDetails[groupId]?.members ?? []))") {
                                Button("Cancel invitation", systemImage: "xmark.circle", role: .destructive) {
                                    store.cancellingInvitation = CancelInvitationAsk(groupId: groupId, invitation: invitation)
                                }
                            }
                            .menuItems()
                        } label: {
                            Image(systemName: "ellipsis").dynamicTypeSize(...DynamicTypeSize.xxxLarge).foregroundStyle(Alpine.inkMuted).frame(width: 44, height: 44).contentShape(Rectangle())
                        }
                        .buttonStyle(.borderless)
                        .accessibilityLabel("More for \(email)")
                        // The dots end where the other rows' do; the 44pt around them is reach.
                        .padding(.trailing, -Alpine.Space.s3)
                    }
                    .padding(.vertical, Alpine.Space.s1)
                    .frame(minHeight: Theme.row)
                    .itemRow()
                }
            } header: {
                SectionTitle("Invitations")
            }
        }
    }

    /* "Name (address)" for a member who invited, else "a manager" (the web's inviter()). */
    static func inviter(_ invitation: FamilyInvitation, among members: [GroupDetail.Member]) -> String {
        guard let id = invitation.invitedBy?.lowercased(),
              let member = members.first(where: { $0.userId.lowercased() == id }), !member.name.isEmpty else { return "a manager" }
        return member.email.flatMap { $0.isEmpty ? nil : "\(member.name) (\($0))" } ?? member.name
    }

    /* "29 December", or "29 December 2027" in another year. */
    static func until(_ iso: String) -> String? {
        let parse = ISO8601DateFormatter()
        parse.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        guard let date = parse.date(from: iso) ?? ISO8601DateFormatter().date(from: iso) else { return nil }
        if Calendar.current.isDate(date, equalTo: .now, toGranularity: .year) {
            return date.formatted(.dateTime.day().month(.wide).locale(.dayMonth))
        }
        return date.formatted(.dateTime.day().month(.wide).year().locale(.dayMonth))
    }
}

/*
 * Invite someone: an address, and whether they'll manage the family. Laid out as New family folder
 * below: a short sheet, the title in the bar, Cancel and Send beside it. A refusal takes the place
 * of the line under the field, as on the web, and hands the field back.
 */
struct InviteSheet: View {
    @Environment(DriveStore.self) private var store
    @Environment(\.dynamicTypeSize) private var typeSize
    @FocusState private var focused: Bool

    var body: some View {
        let ask = store.inviting
        let busy = ask?.busy == true
        let empty = ask?.email.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true
        let error = ask?.error
        let manages = ask?.manages == true
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: Alpine.Space.s4) {
                    VStack(alignment: .leading, spacing: Alpine.Space.s2) {
                        TextField("them@example.com", text: Binding(get: { store.inviting?.email ?? "" }, set: { store.typeInvite($0) }))
                            .textContentType(.emailAddress).keyboardType(.emailAddress).textInputAutocapitalization(.never).autocorrectionDisabled()
                            .submitLabel(.send).onSubmit { if !empty { store.sendInvite() } }
                            .focused($focused)
                            .frame(minHeight: Theme.control)
                            .padding(.horizontal, Alpine.Space.s3)
                            .background(Alpine.surface, in: RoundedRectangle(cornerRadius: Alpine.Radius.control, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: Alpine.Radius.control, style: .continuous)
                                .strokeBorder(error != nil ? Alpine.danger : Alpine.field, lineWidth: error != nil ? 2 : 1))
                            .accessibilityLabel("Email")
                            .disabled(busy)
                        if let error {
                            Label(error, systemImage: "exclamationmark.circle").font(Theme.Text.footnote).foregroundStyle(Alpine.danger)
                                .padding(.horizontal, Alpine.Space.s1)
                                .accessibilityLabel("Error: \(error)")
                        } else {
                            Text("The invitation is open for 7 days.").font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted)
                                .padding(.horizontal, Alpine.Space.s1)
                        }
                    }
                    VStack(alignment: .leading, spacing: Alpine.Space.s1) {
                        Toggle("Let them manage the family", isOn: Binding(get: { store.inviting?.manages ?? false }, set: { store.inviteManages($0) }))
                            .font(Theme.Text.body).foregroundStyle(Alpine.ink).tint(Alpine.primaryFill)
                            .disabled(busy)
                        if manages {
                            Text("They’ll manage the family once they’re in.").font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted)
                        }
                    }
                    .padding(.horizontal, Alpine.Space.s1)
                }
                .padding(.horizontal, Alpine.Space.s4).padding(.top, Alpine.Space.s1)
            }
            .scrollBounceBehavior(.basedOnSize)
            .background(Alpine.ground.ignoresSafeArea())
            .navigationTitle("Invite someone")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { store.dismissInvite() }.disabled(busy) }
                ToolbarItem(placement: .confirmationAction) {
                    if busy {
                        ProgressView().accessibilityLabel("Sending")
                    } else {
                        Button("Send") { store.sendInvite() }.disabled(empty).accessibilityLabel("Send invitation")
                    }
                }
            }
        }
        .tint(Alpine.primary)
        // Short as New family folder. Full height only for larger text: offered beside the short one, the keyboard takes it.
        .presentationDetents(typeSize > .xLarge ? [.large] : [.height((error == nil ? 212 : 232) + (manages ? 22 : 0))])
        .interactiveDismissDisabled(busy)
        .onAppear { focused = true }
        // Return ends editing; a refusal hands the field back, so the address can be fixed by typing.
        .onChange(of: error) { _, now in if now != nil { focused = true } }
    }
}

/*
 * New family folder (the web's NewFamilyFolderDialog): a name, made for everyone in the family; its
 * refusal stays on it. Laid out as Drive's New folder prompt (TextPrompt): a short sheet, the title
 * in the bar, Cancel and the action beside it, one field; unlike it, it stays open while the
 * family's member list is signed and sent.
 */
struct NewFamilyFolderSheet: View {
    @Environment(DriveStore.self) private var store
    @Environment(\.dynamicTypeSize) private var typeSize
    let family: String
    @FocusState private var focused: Bool

    var body: some View {
        let ask = store.creatingFolder
        let busy = ask?.busy == true
        let empty = ask?.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true
        let error = ask?.error
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: Alpine.Space.s2) {
                    TextField("Photos", text: Binding(get: { store.creatingFolder?.name ?? "" }, set: { store.typeNewFolder($0) }))
                        .textInputAutocapitalization(.sentences).autocorrectionDisabled()
                        .submitLabel(.done).onSubmit { if !empty { store.createFamilyFolder() } }
                        .focused($focused)
                        .frame(height: Theme.control)
                        .padding(.horizontal, Alpine.Space.s3)
                        .background(Alpine.surface, in: RoundedRectangle(cornerRadius: Alpine.Radius.control, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: Alpine.Radius.control, style: .continuous)
                            .strokeBorder(error != nil ? Alpine.danger : Alpine.field, lineWidth: error != nil ? 2 : 1))
                        .accessibilityLabel("Name")
                        .disabled(busy)
                    if let error {
                        Label(error, systemImage: "exclamationmark.circle").font(Theme.Text.footnote).foregroundStyle(Alpine.danger)
                            .padding(.horizontal, Alpine.Space.s1)
                            .accessibilityLabel("Error: \(error)")
                    }
                }
                .padding(.horizontal, Alpine.Space.s4).padding(.top, Alpine.Space.s1)
            }
            .scrollBounceBehavior(.basedOnSize)
            .background(Alpine.ground.ignoresSafeArea())
            .navigationTitle("New family folder")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { store.dismissNewFolder() }.disabled(busy) }
                ToolbarItem(placement: .confirmationAction) {
                    if busy {
                        ProgressView().accessibilityLabel("Creating")
                    } else {
                        Button("Create") { store.createFamilyFolder() }.disabled(empty)
                    }
                }
            }
        }
        .tint(Alpine.primary)
        // Short as Drive's prompt. Full height only for larger text: offered beside the short one, the keyboard takes it.
        .presentationDetents(typeSize > .xLarge ? [.large] : [.height(error == nil ? 160 : 188)])
        .interactiveDismissDisabled(busy)
        .onAppear { focused = true }
        // Return ends editing; a refusal hands the field back, so the name can be fixed by typing.
        .onChange(of: error) { _, now in if now != nil { focused = true } }
    }
}

/*
 * Let them in, asked once (the web's Let them in dialog): who joins, where, and only when their
 * invitation's statement gives it as this phone checks it, that they'll manage the family. Shown
 * once that check answered; Cancel only closes.
 */
struct LetInDialog: ViewModifier {
    @Environment(DriveStore.self) private var store
    let groupId: String
    let shown: Bool

    static func message(_ ask: LetInAsk) -> String {
        let words = "\(ask.person.name) (\(ask.person.email)) joins \(ask.summary.name) and gets the family folders."
        switch ask.preview {
        case .failed: return words + "\n\nHushOS couldn’t check this invitation right now."
        case .ready(let roles) where roles.contains(.members): return words + "\n\n\(firstName(ask.person.name)) will manage the family."
        default: return words
        }
    }

    func body(content: Self.Content) -> some View {
        content
            .alert(store.lettingIn.map { "Let \(firstName($0.person.name)) in?" } ?? "",
                   isPresented: Binding(get: { shown && store.lettingIn?.groupId == groupId && store.lettingIn?.preview != .checking },
                                        set: { if !$0 { store.lettingIn = nil } }),
                   presenting: store.lettingIn) { ask in
                Button("Cancel", role: .cancel) {}
                if ask.preview == .failed {
                    Button("Try again") { store.retryLetIn(ask) }
                } else {
                    Button("Let them in") { store.confirmLetIn(ask) }
                }
            } message: { ask in
                Text(Self.message(ask))
            }
    }
}

/* What the family page adds for its managers: the dialogs, the changed-account steps and the notices to read. */
struct FamilyManageDialogs: ViewModifier {
    @Environment(DriveStore.self) private var store
    @State private var onScreen = false
    let groupId: String
    /* Whether the page is the one on screen: only it presents (FamilyPage.shown). */
    let shown: Bool

    func body(content: Self.Content) -> some View {
        content
            .modifier(LetInDialog(groupId: groupId, shown: shown))
            .sheet(isPresented: Binding(get: { shown && store.inviting?.groupId == groupId }, set: { if !$0 { store.dismissInvite() } })) {
                InviteSheet().environment(store)
            }
            .sheet(isPresented: Binding(get: { shown && store.creatingFolder?.groupId == groupId }, set: { if !$0 { store.dismissNewFolder() } })) {
                NewFamilyFolderSheet(family: store.familyList?.first(where: { $0.id == groupId })?.name ?? "the family").environment(store)
            }
            .alert(store.turningDown.map { "Turn \(firstName($0.person.name)) down?" } ?? "",
                   isPresented: Binding(get: { shown && store.turningDown?.groupId == groupId }, set: { if !$0 { store.turningDown = nil } }),
                   presenting: store.turningDown) { ask in
                Button("Turn down", role: .destructive) { store.turnDown(ask) }
                Button("Cancel", role: .cancel) {}
            } message: { ask in
                Text("They’ll need a new invitation to join \(ask.family).")
            }
            .alert(store.deletingFolder.what.map { "Delete “\($0.name)”?" } ?? "",
                   isPresented: Binding(get: { shown && store.deletingFolder.shown && store.deletingFolder.what?.groupId == groupId }, set: { if !$0 { store.deletingFolder.shown = false } }),
                   presenting: store.deletingFolder.what) { ask in
                if ask.loss == .failed { Button("Try again") { store.askDeleteFolder(ask) } } else if ask.loss.isKnown {
                    Button("Delete", role: .destructive) {
                        store.deleteFamilyFolder(ask) { onScreen && store.deletingFolder.follow($0) }
                    }
                }
                Button("Cancel", role: .cancel) {}
            } message: { ask in
                Text(["Everyone in \(ask.family) loses it now, and it can’t be restored. Copies people kept stay with them.", ask.loss.words(after: ask.after)].compactMap(\.self).joined(separator: " "))
            }
            .onAppear { onScreen = true }
            .onDisappear { onScreen = false }
            .alert(store.cancellingInvitation.map { $0.invitation.email.isEmpty ? "Cancel this invitation?" : "Cancel the invitation to \($0.invitation.email)?" } ?? "",
                   isPresented: Binding(get: { shown && store.cancellingInvitation?.groupId == groupId }, set: { if !$0 { store.cancellingInvitation = nil } }),
                   presenting: store.cancellingInvitation) { ask in
                Button("Cancel invitation", role: .destructive) { store.cancelInvitation(ask) }
                Button("Keep invitation", role: .cancel) {}
            } message: { _ in
                Text("The link in their email stops working.")
            }
            .sheet(item: Binding(get: { shown ? store.manageChange : nil }, set: { store.manageChange = $0 })) { ask in
                NavigationStack {
                    // Resolved (Continue, or checked): Let them in goes on for them. Closing only closes.
                    ContactStepView(step: .changed(ask.change), resolved: { store.letIn(ask.summary, ask.person, expected: ask.expected) }, presented: true) { store.manageChange = nil }
                }
                .environment(store)
            }
            .alert(store.manageNotices.shown?.text ?? "",
                   isPresented: Binding(get: { shown && store.removing == nil && store.manageNotices.shown?.untilRead == true }, set: { if !$0 { store.manageNotices.dismiss() } })) {
                Button("OK", role: .cancel) {}
            }
    }
}

/* A manager's dialogs about someone on the family page: RoleConfirm, and Remove from family. */
struct FamilyRoleDialogs: ViewModifier {
    @Environment(DriveStore.self) private var store
    let groupId: String
    let shown: Bool

    private var familyName: String {
        if let name = store.familyNames[groupId] { return name }
        return store.familyList?.first(where: { $0.id == groupId })?.name ?? "the family"
    }

    /* The web's RoleConfirm: what the change means, and its own action (Android #276's words). */
    static func roleTitle(_ ask: RoleAsk, family: String) -> String {
        let who = firstName(ask.member.name)
        switch ask.kind {
        case .manage: return "Let \(who) manage the family?"
        case .stop: return "Stop \(who) managing the family?"
        case .organizer, .finish: return "Make \(who) the organizer?"
        case .standIn: return "Make \(who) the stand-in?"
        // Never asked (stopStandIn).
        case .noStandIn: return ""
        case .askTakeover: return "Ask to take over \(family)?"
        }
    }

    static func roleBody(_ ask: RoleAsk, family: String) -> String {
        let who = firstName(ask.member.name)
        switch ask.kind {
        case .manage: return "\(who) can invite people, let them in and change who manages \(family)."
        case .stop: return "\(who) keeps the family folders, but can’t change who’s in \(family) any more."
        case .organizer, .finish: return "\(who) takes over the family’s billing."
        case .standIn:
            let replaced = ask.replaces.map { " \(who) replaces \(firstName($0.name))." } ?? ""
            return "\(who) can ask to take over. If nobody who manages \(family) opens HushOS in the 30 days after that, \(who) can manage it. Everyone in the family sees this.\(replaced)"
        case .noStandIn: return ""
        case .askTakeover: return "Everyone who manages \(family) is told. If none of them opens HushOS for 30 days, you can take over."
        }
    }

    static func roleAction(_ ask: RoleAsk) -> String {
        switch ask.kind {
        case .manage: return "Let them manage"
        case .stop: return "Stop managing"
        case .organizer, .finish: return "Make organizer"
        case .standIn, .noStandIn: return "Make stand-in"
        case .askTakeover: return "Ask"
        }
    }

    func body(content: Self.Content) -> some View {
        content
            .alert(store.roleAsk.map { Self.roleTitle($0, family: familyName) } ?? "",
                   isPresented: Binding(get: { shown && store.roleAsk?.groupId == groupId }, set: { if !$0 { store.roleAsk = nil } }),
                   presenting: store.roleAsk) { ask in
                Button(Self.roleAction(ask)) { store.confirmRole(ask) }
                Button("Cancel", role: .cancel) {}
            } message: { ask in
                Text(Self.roleBody(ask, family: familyName))
            }
            .sheet(isPresented: Binding(get: { shown && store.removing?.groupId == groupId }, set: { if !$0 { store.dismissRemove() } })) {
                if let sheet = store.removing { RemoveMemberSheet(sheet: sheet, family: familyName).environment(store) }
            }
    }
}

/*
 * Remove {first} from {family}? (the web's RemoveDialog): what it takes away, once more for the plans it ends, then its steps
 * and what it came to. Its state is the store's, and nothing here closes it while it runs.
 */
struct RemoveMemberSheet: View {
    @Environment(DriveStore.self) private var store
    @Environment(\.dynamicTypeSize) private var typeSize
    let sheet: RemovalSheet
    let family: String

    private var who: String { firstName(sheet.member.name) }

    var body: some View {
        VStack(spacing: Alpine.Space.s3) {
            // The words scroll and the buttons stay: at the largest text a short sheet would cut what is being confirmed.
            ScrollView {
                VStack(alignment: .leading, spacing: Alpine.Space.s3) {
                    Text(title).font(Theme.Text.headline).foregroundStyle(Alpine.ink)
                    if case .askingPlans(let line, _, _) = sheet.phase {
                        Text(line).font(Theme.Text.callout).foregroundStyle(Alpine.ink)
                    } else if losesFolders {
                        Text("\(who) loses the family folders straight away.").font(Theme.Text.callout).foregroundStyle(Alpine.ink)
                    }
                    if case .running(let step) = sheet.phase { steps(at: step) }
                    switch sheet.phase {
                    case .done(let end): outcome(end)
                    case .failed(let words): Text(words).font(Theme.Text.callout).foregroundStyle(Alpine.danger)
                    default: EmptyView()
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.top, Alpine.Space.s2)
            }
            .scrollBounceBehavior(.basedOnSize)
            VStack(spacing: Alpine.Space.s2) { buttons }.fixedSize(horizontal: false, vertical: true)
        }
        .padding(Alpine.Space.s4)
        .presentationDetents(typeSize.isAccessibilitySize ? [.large] : [.medium, .large])
        .interactiveDismissDisabled(sheet.running)
    }

    /* Said while it's asked, runs or is done; one that stopped part way took nothing away yet. */
    private var losesFolders: Bool {
        switch sheet.phase {
        case .asking, .running, .done(.removed): true
        default: false
        }
    }

    private var title: String {
        switch sheet.phase {
        case .asking: "Remove \(who) from \(family)?"
        case .askingPlans: "Remove \(who) and end the plan?"
        default: "Remove \(who)"
        }
    }

    private func steps(at step: RemovalStep) -> some View {
        var steps: [(step: RemovalStep, label: String)] = [(.hold, "Pausing \(who)’s changes"), (.remove, "Removing \(who)")]
        if sheet.run.finished { steps.insert((.finish, "Finishing an earlier key change"), at: 1) }
        if sheet.run.demote { steps.insert((.demote, "Stopping \(who) managing the family"), at: 0) }
        let at = steps.firstIndex { $0.step == step } ?? 0
        return VStack(alignment: .leading, spacing: Alpine.Space.s2) {
            ForEach(Array(steps.enumerated()), id: \.element.step) { index, row in
                HStack(spacing: Alpine.Space.s2) {
                    Group {
                        if index < at { Image(systemName: "checkmark").foregroundStyle(Alpine.primary) }
                        else if index == at { ProgressView().controlSize(.small) }
                        else { Color.clear }
                    }
                    .frame(width: 20, height: 20)
                    .accessibilityHidden(true)
                    Text(row.label).font(Theme.Text.callout).foregroundStyle(index <= at ? Alpine.ink : Alpine.inkMuted)
                }
                .accessibilityElement(children: .combine)
                .accessibilityValue(index < at ? "Done" : index == at ? "In progress" : "")
            }
        }
    }

    /* Whether they manage the family and paused this manager first: the way on is to stop them managing it. */
    private var heldByThem: Bool {
        if case .done(.held(let by?, true)) = sheet.phase { by.lowercased() == sheet.member.userId.lowercased() } else { false }
    }

    @ViewBuilder private func outcome(_ end: RemovalEnd) -> some View {
        let (words, refused) = switch end {
        case .removed: (RemovalWords.removed(who, from: family), false)
        case .held where heldByThem: (RemovalWords.heldByThem(who, family: family), false)
        case .held(let by, _):
            // Nobody else is named on a guess.
            (RemovalWords.held(by: by.flatMap { $0.lowercased() == sheet.member.userId.lowercased() ? nil : store.memberNames(sheet.groupId)[$0.lowercased()] },
                               who: who, family: family), false)
        case .changed: (RemovalWords.gone(who, from: family), false)
        case .moved: (RemovalWords.moved(family), false)
        case .pending(let words): (words, false)
        case .failed(let words): (words, true)
        case .wiped: (RemovalWords.wiped(family), false)
        case .endsLapsed: ("", false)
        }
        Text(words).font(Theme.Text.callout).foregroundStyle(refused ? Alpine.danger : Alpine.ink)
    }

    @ViewBuilder private var buttons: some View {
        switch sheet.phase {
        case .asking:
            action("Remove from family") { store.removeMember(demote: false) }
            close("Cancel")
        case .askingPlans(_, let ids, let carried):
            action("Remove and end the plan") { store.removeMember(demote: sheet.run.demote, endsLapsed: ids, carried: carried) }
            close("Cancel")
        case .running:
            close("Close")
        case .failed:
            Button { store.askRemoveAgain() } label: { Text("Try again").frame(maxWidth: .infinity) }.buttonStyle(PrimaryCapsuleStyle())
            close("Close")
        case .done(let end):
            if heldByThem { action("Stop managing, then remove") { store.removeMember(demote: true) } }
            close(end == .removed ? "Done" : "Close")
        }
    }

    private func action(_ label: String, _ act: @escaping () -> Void) -> some View {
        Button(action: act) { Text(label).frame(maxWidth: .infinity) }.buttonStyle(DangerCapsuleStyle())
    }

    private func close(_ label: String) -> some View {
        Button { store.dismissRemove() } label: { Text(label).frame(maxWidth: .infinity) }
            .buttonStyle(SecondaryCapsuleStyle())
            .disabled(sheet.running)
    }
}
