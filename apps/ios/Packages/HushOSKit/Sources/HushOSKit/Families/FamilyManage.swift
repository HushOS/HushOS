import Foundation
import HushOSCore
import os

private let manageLog = Logger(subsystem: "com.hushos.app", category: "family")

/*
 * A manager's side of joining (docs/groups-mobile-plan.md iOS 5a, Android's #265, the web's
 * groups/outbox.ts and stageLocked): invite by email, turn down or let in whoever waits, and
 * cancel an invitation. Letting someone in is a roster call the core signs (`admit_body`): it is
 * kept on this device before it is sent (the outbox), so an unknown outcome is sent again as the
 * same bytes, after a kill too, and never signed twice; the core judges a kept call before every
 * send (`outbox_open`) against the committed chain and the settings read just now.
 *
 * - Settings first: a send reads the settings afresh; a read that gets no answer sends nothing,
 *   and the call stays kept.
 * - Not-member from any step is the removal path (removedInTurn): published, and the family's
 *   kept calls go with the wipe.
 * - A second press while a call is unanswered sends that call again; nothing new is signed.
 * - One staging gate for every roster call (`stageCall`, Android #281's): whatever is kept for the
 *   family is sent first (what each came to kept until the screens say it, keptEnds), and nothing new
 *   is staged while any is still unresolved, so a new roster never overtakes a kept call.
 * - Staging syncs the chain first and checks the head the server serves against it, and reads
 *   the newcomer's keys from route 16 again every time.
 * - A store that can't be read is never read as empty: nothing is signed or sent.
 */

/* What became of a kept call. */
public enum CallEnd: Sendable, Equatable {
    case landed
    /* Superseded or stale: another change landed first; nothing of this one was applied. */
    case stale
    /* Not sent, or no answer: still kept, sent again later. The words to show. */
    case pending(String)
    case refused(String)
    /* Kept for keys the newcomer had before their account changed: held, never sent. */
    case otherKeys
    /* Someone else's kept call, left alone. */
    case other
    case wiped
}

/* What Let them in came to. */
public enum LetIn: Sendable, Equatable {
    case landed
    case pending(String)
    case refused(String)
    /* Their account changed since this phone pinned them: said first, then Continue. */
    case changed(AccountChange)
    /* An earlier Let them in for them, for keys they had before, is kept: drop it first. */
    case keptOther
    case wiped
}

enum Staged {
    case call(StagedCall)
    case refused(String)
    case wiped
    /* The core found nothing to change (`UNCHANGED`). */
    case unchanged
    /* An earlier change kept here is unresolved: nothing was staged (the gate). */
    case waiting
}

/* A refusal a build met before anything was signed, in its words. */
struct StageRefused: Error { let words: String }

public enum ManageWords {
    public static let keptOnDevice = "Kept on this device."
    public static let keysUnread = "HushOS couldn’t load everyone’s keys. Try again."
    /* Someone whose keys were made anew: only a manager's Continue takes them back in, before anything that needs their keys. */
    static func accountChanged(_ first: String?) -> String {
        "\(first.map { "\($0)’s" } ?? "Someone’s") account changed. Press Continue first, then try again."
    }
    public static let noSeal = "Another manager needs to open the family first. Try again later."
    public static let grantsDue = "A folder isn’t ready for everyone yet. Try again in a moment."
    public static let poolFull = "Their files don’t fit in the family’s space. Make room, then let them in."

    /* A folder's document that didn't open while its keys were replaced (the web's and Android's words). */
    static func cleared(_ kind: String) -> String {
        "A family folder’s \(kind == "tags" ? "tags" : "settings") couldn’t be opened during a key change, and are now empty."
    }

    static func changesLost(_ family: String) -> String {
        "A change to \(family) was lost before it was sent. Make it again."
    }

    static func keepsChanging(_ family: String) -> String { "\(family) keeps changing. Try again in a moment." }
    static func couldntCheck(_ family: String) -> String { "Couldn’t check \(family). Try again." }
    /* A new family folder kept on this phone that another manager's change overtook: nothing of it was made. */
    public static func folderNotMade(_ family: String) -> String { "The folder wasn’t made because \(family) changed. Make it again." }
    /* The gate's words (Android #281's): an earlier change of this phone's is still unresolved. */
    public static func earlierWaiting(_ family: String) -> String { "An earlier change is still being sent. Try again soon." }
    /* The core's and the web's words (roster_calls.rs). */
    /* NO_ACCOUNT: the ledger hasn't had the account opened in it (no family sync since this process started). */
    static let unlockFirst = "Unlock your account first."
    /* The core's refusal of a signature with keys the member list doesn't name (STALE_ENTRY), never said as it is. */
    static let staleEntry = "Your entry on the family’s member list is not your current keys. Fold in your new keys first."
    static let unchanged = "That doesn’t change their roles."
    /* The core's refusal to seal to keys other than the ones an entry names (NOT_LISTED). */
    static let notListed = "This person’s keys are not the ones on the group’s member list."
    /* As `unchanged`, for members' new keys: the list names everyone's already. */
    static let keysUnchanged = "Everyone’s keys are up to date."
    /* A member whose pin is missing, or isn't of the keys HushOS serves (NOT_CHECKED, NOT_THE_PINNED_KEYS). */
    static let pinRefused = ["Check their words first.", "These are not the keys whose words were checked."]
    static let organizerFirst = "Make someone else the organizer first."
    /* The roles the admission would give aren't what Let them in showed: nothing was sent. */
    public static func invitationChanged(_ first: String?) -> String {
        "\(first.map { "\($0)’s" } ?? "Their") invitation changed. Open Let them in again."
    }
    public static func notWaiting(_ first: String?) -> String {
        first.map { "\($0) isn’t waiting to join any more." } ?? "They aren’t waiting to join any more."
    }

    /*
     * What Let them in says in passing: in, or kept on this device with why it isn't in yet (the
     * words the outbox gave, as Android #265 says them). Nil for outcomes said elsewhere.
     */
    public static func letIn(_ outcome: LetIn, first: String, family: String, manages: Bool = false) -> String? {
        switch outcome {
        case .landed: return manages ? "\(first) is in \(family). \(first) manages the family." : "\(first) is in \(family)"
        case .pending(let reason): return "Saved on this device. \(reason)"
        default: return nil
        }
    }

    /*
     * What a manager is told, until read, of a kept call the resume let go of: a refusal in its own
     * words; an admission another change overtook (nothing of it was made: they're let in again,
     * Android #276's words); nil for one that landed. `name`: a person's first name, if known.
     */
    public static func resumed(_ end: CallEnd, route: ChainRoute?, family: String = "The family", name: (String) -> String?) -> String? {
        switch (end, route) {
        case (.refused(let words), _): return words
        case (.stale, .admit(let userId)?): return "\(name(userId) ?? "Someone waiting to join") wasn’t let in earlier. Let them in again."
        // A role change another change overtook: nothing of it was made (Android #276's words, the web's `stale`).
        case (.stale, .member?), (.stale, .remove?): return "\(family) changed while you were working on it. Try again."
        // A new folder kept here that another manager's change overtook: it wasn't made (Android's words).
        case (.stale, .areas?): return ManageWords.folderNotMade(family)
        default: return nil
        }
    }

    /* A roster call's refusal, code by code, in the web's words (copy.ts), "Try again" where the web says to reload. */
    public static func call(_ answer: CallAnswer, family: String?, first: String? = nil) -> String {
        let family = family ?? "this family"
        let detail = answer.detail
        switch answer.code {
        case "invalid":
            switch detail["reason"] as? String {
            case "stand-in": return StandInWords.notOffered
            case "stand-in-managers": return StandInWords.tooMany
            default: return "Couldn’t save that change. Try again."
            }
        case "succession-due": return "A manager needs to finish an earlier change first. Try again later."
        case "left-due": return "Someone left the family. A manager must finish that before anyone joins or roles change."
        case "members-changed", "stale": return "\(family) changed while you were working on it. Try again."
        case "busy": return "This plan is already changing. Try again in a moment."
        case "seats":
            switch detail["reason"] as? String {
            case "no-plan": return "Choose a plan for \(family) before letting anyone in."
            case "payer": return "Every place in \(family) is taken. Ask the person who pays to add one."
            case "cap": return "The plan for \(family) allows no more members."
            default: return "Every place in \(family) is taken."
            }
        case "no-plan": return "Choose a plan for \(family) first, to invite people and make family folders."
        case "in-family":
            if detail["reason"] as? String == "newcomer" { return "They’ve joined another family since they accepted. They can join yours once they leave it." }
            return "You’re in a family already. Leave it before you create another."
        case "pool-full": return poolFull
        case "unsupported": return "Update HushOS to do this."
        case "forbidden": return "Only someone who manages the family can do that."
        case "not-member": return "You’re not in this family any more."
        case "not-pending": return notWaiting(first)
        case "held": return "Another manager paused your changes for now."
        case "rotating", "epoch-stale", "root-moved", "document-stale": return "A family folder is being updated. Try again in a moment."
        case "root-mid-rotation": return "A family folder is stuck in a key change. Contact the server’s operator."
        case "not-rotating", "area-moved": return "A family folder changed meanwhile. Try again."
        case "no-seal": return noSeal
        // Only a folder's deletion is refused with this, and only one sent again later says it: the question comes up again otherwise.
        case FilesWaiting.code: return "A family folder wasn’t deleted: more files came in."
        case "area-limit":
            if let limit = detail["limit"] as? Int { return "A family can have at most \(limit) folders here." }
            return "This family can’t have more folders here."
        case "grants-due": return grantsDue
        case "already-member": return "That person is already in the family."
        case "too-large": return "That change is too large for this server."
        case "rate-limited": return "Too many tries. Try again later."
        case "unavailable": return "Something went wrong. Try again in a moment."
        case nil:
            return answer.status == 0 ? GroupsAPIError.noAnswer : "Something went wrong. Try again in a moment."
        default: return "Couldn’t save that change. Try again."
        }
    }

    /* An invitation's refusal: its own words for an address, the server's for anything it words itself. */
    public static func invite(_ error: Error) -> String {
        guard let refused = error as? GroupsAPIError else { return FamilyWords.error(error) }
        switch refused.code {
        case "invalid": return "Enter their whole email address, like them@example.com."
        case "exists": return "That address already has an open invitation."
        case "already-member": return "That person is already in the family."
        case "rate-limited": return refused.message
        default:
            if refused.status == 409 || refused.status == 402 { return refused.message }
            return FamilyWords.error(refused)
        }
    }
}

extension FamilySync {
    /* The pause before a resend: half a second times the sends so far (tests: none). */
    @TaskLocal static var resendPause: Duration = .milliseconds(500)
    /* This phone's clock, for an invitation's expiry and whether a statement is past it (tests: a fixed one). */
    @TaskLocal static var clock: @Sendable () -> Date = { Date() }
    /* How long an invitation is open (the server's and the core's INVITATION_DAYS). */
    static let invitationDays: UInt64 = 7

    /* This phone's clock now, in whole seconds since the epoch. */
    static var nowSeconds: UInt64 { UInt64(max(0, clock().timeIntervalSince1970.rounded(.down))) }
    static let sendsPerCall = 3
    static let fixesPerCall = 3

    func familyName(_ groupId: String) -> String { families[groupId] ?? summaries[groupId]?.name ?? "this family" }

    // MARK: Lists and plain manager actions

    /* Route 16: who waits to join. */
    public func waitingToJoin(_ groupId: String) async throws -> [PendingPerson] { try await notMemberLetsGo(groupId) { try await self.api.pending(groupId) } }

    /*
     * Whose Let them in a tapped "waiting to join" notice opens (the web's letInTarget): the person
     * it names, or with none named (an event from before it named anyone) whoever has waited longest
     * and can be let in now (route 16 lists them oldest first). Someone in another family can't be let
     * in, so never opens. Nil when the one named isn't waiting any more (another manager let them in):
     * the page shows as it is.
     */
    /* Where a tapped "waiting to join" notice lands. */
    public enum WaitingLanding: Sendable, Equatable {
        /* Its family is the one this account is in: its page, Let them in opened there. */
        case letIn(groupId: String)
        /* Another family than the one this account is in now: that one's page, nothing opened. */
        case family(groupId: String)
        /* No family: Account. */
        case account
    }

    /*
     * A notice names the family it is about; the person waiting is looked for only when that is the
     * family this account is in (active) now (the web's family link). A notice about a family left
     * since, or another account's, never opens anyone's Let them in.
     */
    public static func waitingLanding(_ groupId: String, families: [GroupSummary]) -> WaitingLanding {
        let mine = families.first { $0.state == "active" } ?? families.first
        guard let mine else { return .account }
        return mine.state == "active" && mine.id.lowercased() == groupId.lowercased() ? .letIn(groupId: mine.id) : .family(groupId: mine.id)
    }

    public static func letInTarget(_ pending: [PendingPerson], waiting: String?) -> PendingPerson? {
        guard let waiting else { return pending.first { !$0.inFamily } }
        return pending.first { $0.userId.lowercased() == waiting.lowercased() && !$0.inFamily }
    }

    /* Route 12: the invitations still open. */
    public func openInvitations(_ groupId: String) async throws -> [FamilyInvitation] {
        try await notMemberLetsGo(groupId) { try await self.api.invitations(groupId) }
    }

    /* Route 4: the family renamed, for a manager (the web's Rename family), as typed (trimmed). */
    public func renameFamily(_ groupId: String, to name: String) async throws {
        try await notMemberLetsGo(groupId) { try await self.api.rename(groupId, name: name.trimmingCharacters(in: .whitespacesAndNewlines)) }
    }

    /*
     * Route 11: an invitation to `email`, as typed (trimmed), with the roles it asks for (`manages`:
     * managing the family) in this account's signed statement of it (the web's signedInvitation, 6.8):
     * the id is picked here, the statement signed by the core as a manager on the committed member
     * list (synced first when none is committed here), and sent with it. Whoever lets them in applies
     * those roles in the admission, with no second question.
     */
    public func invite(_ summary: GroupSummary, email: String, manages: Bool) async throws {
        families[summary.id] = summary.name
        summaries[summary.id] = summary
        let groupId = summary.id
        let address = email.trimmingCharacters(in: .whitespacesAndNewlines)
        let roles: [GroupRole] = manages ? [.members] : []
        let invitationId = UUID().uuidString.lowercased()
        // Once per send, from this phone's clock: the server takes it within five minutes of its own now + 7 days.
        let expiresAt = Self.nowSeconds + Self.invitationDays * 86_400
        try await exclusive(groupId) {
            do {
                try await self.inviteInTurn(summary, email: address, roles: roles, invitationId: invitationId, expiresAt: expiresAt)
            } catch let error as GroupsAPIError where error.isNotMember {
                _ = await self.removedInTurn(groupId)
                throw error
            }
        }
    }

    /*
     * The statement signed and sent, in the family's turn. The family is synced first when no member
     * list is committed here, or (a cold start, Android's order) no sync has opened the account in the
     * ledger yet.
     */
    private func inviteInTurn(_ summary: GroupSummary, email: String, roles: [GroupRole], invitationId: String, expiresAt: UInt64) async throws {
        let groupId = summary.id
        var synced = false
        var listed = false
        // The server takes one under the keys this account has now: another device may have upgraded it while this phone was open.
        _ = try await vault.servedIdentityKeys()
        // Room for new keys listed anew where another change got ahead of them.
        for _ in 0 ..< 5 {
            let answer: InvitationSigned
            do {
                answer = try ledger.invitationSign(me: try await vault.ownIdentities(), identity: try await vault.currentIdentityEnvelope(),
                                                   groupId: groupId, invitationId: invitationId, email: email, roles: roles, expiresAt: expiresAt)
            } catch is CoreError where !synced {
                // A cold start (no family sync has opened the account in the ledger yet), or refused over the list this phone
                // last saw: synced first, as for no member list. What is refused over the newest one is the answer, but for keys
                // it doesn't name.
                answer = .syncFirst
            } catch let error as CoreError where !listed && FamilyWords.message(of: error) == ManageWords.staleEntry {
                // It counts under the keys their entry names alone, so new ones go on the list before it.
                let due = try await api.managersDue(groupId)
                guard newKeysDue(groupId, due).contains(userId.lowercased()) else { throw error }
                listed = try await listNewKeys(summary, newKeysCalls(groupId, due, only: [userId.lowercased()])) != .again
                synced = false
                // A family that couldn't be read is said by the sync that comes next.
                let asked = try await lookForUnlinked(groupId) ? heldUpBy(groupId, due) : []
                if !asked.isEmpty { throw FamilyFailure(message: try await changedWords(groupId, asked)) }
                answer = .syncFirst
            }
            switch answer {
            case .signed(let signed):
                try await api.invite(groupId, email: email, roles: roles, invitationId: invitationId, signed: signed)
                return
            case .syncFirst:
                guard !synced else { break }
                synced = true
                let state = await syncInTurn(groupId)
                // A 401 the sync met is the lost session.
                if case .failed? = state, let ended = endedBy {
                    if case DriveAPIError.notAuthenticated = ended { throw ended }
                    if case AuthError.sessionEnded = ended { throw ended }
                }
                switch state {
                case .accepted?: continue
                case .wiped?: throw FamilyFailure.notInFamily
                case .failed(let words, _)?: throw FamilyFailure(message: words)
                default: throw FamilyFailure(message: ManageWords.couldntCheck(summary.name))
                }
            }
        }
        throw FamilyFailure(message: ManageWords.couldntCheck(summary.name))
    }

    /*
     * The invitation `person` accepted, as the core takes it for Let them in: route 16's id and
     * signed statement, the inviter's ML-DSA key as route 6 serves it, and their address as the page
     * shows it. Nil with no signed invitation, or no inviter to check it against (their account is
     * gone): they are let in as a plain member.
     */
    static func admitInvitation(_ person: PendingPerson, identities: [String: MemberIdentity], now: UInt64) -> AdmitInvitation? {
        guard let invitation = person.invitation, let inviter = invitation.invitedBy?.lowercased(),
              let mlDsa = identities[inviter]?.identity?.mlDsaPublicKey else { return nil }
        return AdmitInvitation(invitationId: invitation.id.lowercased(), statement: invitation.statement, signature: invitation.signature,
                               inviterMlDsaPublicKey: mlDsa, email: person.email, now: now)
    }

    /*
     * The roles a staged admission's member list gives `userId` (its `roster.statement`, parsed by the
     * core); nil when the body doesn't hold one for them.
     */
    static func admittedRoles(body: String, userId: String) -> [GroupRole]? {
        guard let object = try? JSONSerialization.jsonObject(with: Data(body.utf8)) as? [String: Any],
              let roster = object["roster"] as? [String: Any], let statement = roster["statement"] as? String,
              let bytes = try? base64urlDecode(value: statement), let parsed = try? rosterParse(statement: bytes) else { return nil }
        return parsed.members.first { $0.userId.lowercased() == userId.lowercased() }?.roles
    }

    private static func gives(_ body: String, to userId: String, exactly roles: [GroupRole]) -> Bool {
        Set(admittedRoles(body: body, userId: userId) ?? []) == Set(roles)
    }

    /*
     * What Let them in will give `person`, as this device checks their invitation's statement on the
     * member list it committed (the web's invitedRolesFor): the roles it gives, none without a signed
     * invitation. A statement that doesn't check out (signed by no manager here, for another family,
     * invitation or address, changed since, or past its expiry by this phone's clock) gives none: they go in as a plain member, nothing
     * alarming is said, and it is logged as the integrity failure it is. The admission checks it again.
     */
    public func invitedRoles(_ groupId: String, _ person: PendingPerson) async throws -> [GroupRole] {
        guard person.invitation != nil else { return [] }
        let identities = try await notMemberLetsGo(groupId) { try await self.fetchIdentities(groupId) }
        guard let invitation = Self.admitInvitation(person, identities: identities, now: Self.nowSeconds) else { return [] }
        guard let roles = ledger.invitedRoles(groupId: groupId, invitation: invitation) else {
            manageLog.error("An invitation’s statement did not check out on this device: let in as a plain member (invitation \(invitation.invitationId, privacy: .public)).")
            return []
        }
        return roles
    }

    /*
     * Route 26: Not now, in the family's turn. Every Let them in kept for them goes first, and
     * only then is the decline sent: turning down and accepting again move no revision, so a kept
     * admission that outlived a decline (its answer lost, or a cleanup that couldn't run after it)
     * would still apply after a later invitation, with nobody pressing Let them in. A decline that
     * then fails has cost nothing the manager wanted: Let them in signs a new one.
     */
    public func turnDown(_ groupId: String, userId person: String) async throws {
        try await exclusive(groupId) {
            try await self.dropKeptAdmissionsInTurn(groupId, of: person, heldOnly: false)
            do {
                try await self.api.decline(groupId, userId: person)
            } catch let error as GroupsAPIError where error.isNotMember {
                _ = await self.removedInTurn(groupId)
                throw error
            }
        }
    }

    /* Route 13: Cancel invitation. */
    public func cancelInvitation(_ groupId: String, invitationId: String) async throws {
        try await notMemberLetsGo(groupId) { try await self.api.cancelInvitation(groupId, invitationId) }
    }

    /* `body`, with a not-member answer let go of as a removal (published) before it is thrown on. */
    private func notMemberLetsGo<T: Sendable>(_ groupId: String, _ body: @escaping @Sendable () async throws -> T) async throws -> T {
        do {
            return try await body()
        } catch let error as GroupsAPIError where error.isNotMember {
            _ = await removedNow(groupId)
            throw error
        }
    }

    // MARK: The outbox

    /*
     * Every call kept for the family, sent again (or let go of) in the family's turn: what each
     * came to, by outbox id. Stops at a removal. A store that can't be read throws. What each call
     * that is let go of came to is kept to be said before its entry is deleted (`keptEnds`), so it
     * is said even when whoever asked has stopped waiting (a page left mid-resend, a relaunch).
     * `handed` hears what a handover the resume finished came to, after the turn is let go of: it
     * may sync. Last, removals that stopped part way go on (`continueRemovals`).
     */
    public func resumeOutbox(_ groupId: String, names: [String: String] = [:],
                             handed: (@Sendable (String, RoleEnd) async -> Void)? = nil) async throws -> [String: CallEnd] {
        let user = userId
        let (out, settled) = try await exclusive(groupId) { () -> ([String: CallEnd], (String, RoleEnd)?) in
            var out: [String: CallEnd] = [:]
            var settled: (String, RoleEnd)?
            do {
                for kept in try self.records.outboxList(userId: user, groupId: groupId) {
                    let end = try await self.sendKept(groupId, outboxId: kept.outboxId, entry: kept.entry, only: nil, saysLater: true)
                    out[kept.outboxId] = end
                    if end == .wiped { break }
                }
                // A handover the app stopped in the middle of is finished.
                if !out.values.contains(.wiped) { settled = try await self.finishHandover(groupId, names: names) }
                // Grants a full call left owed and its fill didn't send (no answer, a kill between): this phone has no
                // due pass, so they go at the next open.
                if !out.values.contains(.wiped), let end = try await self.fillDueGrants(groupId) { out["wiped"] = end }
                if !out.values.contains(.wiped) {
                    for (id, end) in try await self.continueRemovals(groupId, names: names) { out[id] = end }
                }
            } catch let error as GroupsAPIError where error.isNotMember {
                _ = await self.removedInTurn(groupId)
                out["wiped"] = .wiped
            }
            return (out, settled)
        }
        // Told once the family's turn is let go of: whoever hears it may sync the family (its own turn), which waited on this one for ever.
        if let (to, end) = settled { await handed?(to, end) }
        return out
    }

    /*
     * One kept call, in the family's turn: the settings read afresh, the core's judgement of it,
     * then sent (as the same bytes, a few times on no answer) and its answer followed. `only`: a
     * call on that route (a person's admission, a change of their roles) looks only at its own;
     * anyone else's is `other`, untouched. An admission giving other roles than Let them in last
     * showed for its person (`confirmRoles`) never goes: it is dropped unsent, `stale`.
     */
    func sendKept(_ groupId: String, outboxId: String, entry kept: String, only: ChainRoute?, saysLater: Bool = false) async throws -> CallEnd {
        var resends = 0
        var fixes = 0
        // A rotating call built again is kept over the old entry, under the same id.
        var entry = kept
        // `saysLater`: a call nobody waits on for its own answer (the resume, the gate) keeps what it came to to be said,
        // first, then its entry goes: a crash in between says it once (one per outbox id), and a relaunch loses nothing.
        // `goesOn`: an end of this call but not of the removal it belongs to (a refusal of removalWaits, or another change
        // landing first), which makes it again and says how it ended itself.
        // The removal a call that landed belongs to, for `sayRemoved` once the family was read.
        @discardableResult func drop(_ end: CallEnd, _ route: ChainRoute?, goesOn: Bool = false, answer: CallAnswer? = nil) async throws -> KeptRemoval? {
            // A call that landed changed the family: a pass's folder listing from before it is asked for again.
            if end == .landed {
                landings &+= 1
                try await landedKept(groupId, outboxId: outboxId)
            }
            var unsaid = FamilyRecords.UnsaidEnd(outboxId: outboxId, end: end, route: route)
            let removal = try records.removal(userId: userId, groupId: groupId, outboxId: outboxId, route: route)
            var ended: KeptRemoval?
            var heard: KeptRemoval?
            if let removal {
                // Its removal ends with it: the call that removes them, one refused, or one lost unopened.
                let over = switch (route, end) {
                case (nil, _): true
                case (.remove?, _), (_, .refused): !goesOn
                default: false
                }
                if over { ended = removal } else { unsaid = nil }
                if over, route != nil, case .refused = end {
                    unsaid = .init(outboxId: outboxId, said: RemovalWords.stopped(removal.first, from: familyName(groupId), code: answer?.code, said: answer?.message))
                }
            }
            // Taken over by a call kept from before, whose answer nobody heard. It may have landed long ago.
            if saysLater, end == .landed, route == .takeover, try await managesNow(groupId) { unsaid = .init(outboxId: outboxId, said: TakeoverWords.landed(familyName(groupId))) }
            if saysLater, let unsaid { try records.keepUnsaid(userId: userId, groupId: groupId, unsaid) }
            // Before the entry goes, so nothing removes them again behind that word.
            // One that landed with nobody waiting is let go of once the family was read (`sayRemoved`, or the next opening).
            if end == .landed, saysLater, var removal {
                removal.landed = ended != nil
                try records.keepRemoval(userId: userId, groupId: groupId, removal)
                heard = removal
            } else if let ended {
                try records.dropRemoval(userId: userId, groupId: groupId, of: ended.userId)
            }
            try handoverHears(end, groupId: groupId, outboxId: outboxId, route: route)
            try records.outboxDelete(userId: userId, groupId: groupId, outboxId: outboxId)
            return heard
        }
        refusals[groupId] = nil
        while true {
            // The settings first, every attempt: a pin changed or dropped on another device decides what is sent.
            do {
                _ = try await vault.familyPin(groupId)
            } catch {
                // The session ended: the app's lost session. Any other failure sends nothing; the call stays kept.
                if case DriveAPIError.notAuthenticated = error { throw error }
                if case AuthError.sessionEnded = error { throw error }
                // Pending only for the caller's own call: whose it is read from the entry (the settings as last read), and
                // one of anyone else, or that doesn't open, is left alone (Codex #285 round 5), never said as kept for them.
                if let only {
                    guard let opened = try? ledger.outboxOpen(groupId: groupId, outboxId: outboxId, userId: userId, entry: entry),
                          Self.same(Self.route(of: opened), only) else { return .other }
                }
                return .pending(Self.transient(error) ? FamilyWords.noAnswer : FamilyWords.error(error))
            }
            let opened: OutboxCall
            do {
                opened = try ledger.outboxOpen(groupId: groupId, outboxId: outboxId, userId: userId, entry: entry)
            } catch CoreError.Sealed {
                // Not this account's, or doesn't open (a master-key rotation since): lost, and said so.
                let end = CallEnd.refused(ManageWords.changesLost(familyName(groupId)))
                try await drop(end, nil)
                return end
            }
            let route: ChainRoute
            switch opened {
            case .send(_, let r, _), .hold(_, let r, _), .landed(_, let r), .superseded(_, let r): route = r
            }
            if let only, !Self.same(route, only) { return .other }
            func said(_ answer: CallAnswer) -> String {
                let family = familyName(groupId)
                return (route == .takeover ? TakeoverWords.of(answer) : nil) ?? ManageWords.call(answer, family: family)
            }
            switch opened {
            case .hold(_, let held, let reason):
                guard reason == .otherKeys else { return .pending(ManageWords.keptOnDevice) }
                // Held for keys they had before, for someone who no longer waits: retired, so it never holds back every change.
                switch try await retireOrphan(groupId, route: held) {
                case nil: return .otherKeys
                // The sync let go of the family (not-member): the wipe took the entry with it.
                case .wiped?: return .wiped
                case let end?:
                    try await drop(end, held)
                    return end
                }
            case .landed:
                let removal = try await drop(.landed, route)
                sayRemoved(removal, await syncInTurn(groupId), groupId, outboxId: outboxId)
                // Landed before (an answer lost): whatever it left owed goes now, as after a send.
                return try await fillDueGrants(groupId) ?? .landed
            case .superseded:
                try await drop(.stale, route, goesOn: true)
                return .stale
            case .send(_, _, let body):
                if case .admit(let person) = route, let confirmed = try records.confirmedRoles(userId: userId, groupId: groupId, person: person),
                   Set((Self.admittedRoles(body: body, userId: person) ?? []).map(Self.role)) != confirmed {
                    try await drop(.stale, route)
                    return .stale
                }
                // Documents this build carried on empty are read once more before it is ever sent, and it is read again.
                if let held = try records.outboxKept(userId: userId, groupId: groupId, outboxId: outboxId), let recheck = held.recheck {
                    do {
                        entry = try await finishRecheck(groupId, outboxId: outboxId, held, body: body, recheck)
                    } catch {
                        return try Self.rebuildWaits(error)
                    }
                    continue
                }
                let answer = try await api.sendCall(groupId, route: route, body: body)
                switch outboxStep(status: UInt16(clamping: max(0, answer.status)), code: answer.code) {
                case .landed:
                    let removal = try await drop(.landed, route)
                    sayRemoved(removal, await syncInTurn(groupId), groupId, outboxId: outboxId)
                    // A call owing more grants than fit carried a full 256: the rest go now, on route 22.
                    if Self.fullOfGrants(body), let end = try await fillDueGrants(groupId) { return end }
                    return .landed
                case .resend:
                    resends += 1
                    if resends >= Self.sendsPerCall { return .pending(said(answer)) }
                    try await Task.sleep(for: Self.resendPause * resends)
                case .rebuild:
                    // Refused for good as it is: a folder it rotates moved. Built again over its own entry, then sent.
                    fixes += 1
                    let words = said(answer)
                    if fixes > Self.fixesPerCall { return .pending(words) }
                    do {
                        switch try await rebuildKept(groupId, route: route, outboxId: outboxId, entry: entry, body: body, answer: answer, words: words) {
                        case .kept(let again): entry = again
                        case .unsent(let words): return .pending(words)
                        }
                    } catch {
                        return try Self.rebuildWaits(error)
                    }
                case .sendGrants:
                    fixes += 1
                    if fixes > Self.fixesPerCall { return .pending(ManageWords.grantsDue) }
                    if let end = try await sendGrants(groupId, answer) { return end }
                case .stale:
                    try await drop(.stale, route, goesOn: true)
                    await syncInTurn(groupId)
                    return .stale
                case .membershipMoved where answer.code == "left-due":
                    // Someone left and isn't marked left yet: this manager's device does that now, and the change is made again
                    // over it by whoever asked for it, as over any other change that landed first.
                    try await drop(.stale, route, goesOn: true)
                    // Being done already: this is the marking itself, overtaken by one more leaving, or a call kept from before.
                    // Nobody waiting for this call's answer: what it came to is kept to be said, and the due work after the next
                    // check, or the change being staged now, finishes the leaving and says its own refusal.
                    // A removal marks them itself, and only then goes on.
                    if case .remove = route { return .stale }
                    if saysLater || finishing.contains(groupId) { return .stale }
                    let marked: CallEnd?
                    do { marked = try await finishDepartures(groupId) } catch is RemovalFirst { marked = .pending(ManageWords.earlierWaiting(familyName(groupId))) }
                    switch marked {
                    case nil, .landed?: return .stale
                    case .wiped?: return .wiped
                    // This call is gone, so neither is said as kept; a removal it was a step of waits for the leaving.
                    case .pending(let words)?:
                        refusals[groupId] = .notYet
                        return .refused(words)
                    case .refused(let words)?: return .refused(words)
                    default: return .stale
                    }
                case .membershipMoved:
                    let end = CallEnd.refused(said(answer))
                    try await drop(end, route, goesOn: true)
                    await syncInTurn(groupId)
                    refusals[groupId] = .answered(answer)
                    return end
                case .refused:
                    let end = CallEnd.refused(said(answer))
                    try await drop(end, route, goesOn: Self.removalWaits(answer.code), answer: answer)
                    if answer.code == "forbidden" { await syncInTurn(groupId) }
                    refusals[groupId] = .answered(answer)
                    return end
                case .wiped:
                    _ = await removedInTurn(groupId)
                    return .wiped
                }
            }
        }
    }

    /*
     * What goes with a call that landed, before its entry goes: its marks of the folders' lists of shares are this phone's
     * from now on (one that can't be kept takes nothing back), and the documents it carried on empty are kept to be said. Not the
     * folder's links: their makers' devices put those back.
     */
    private func landedKept(_ groupId: String, outboxId: String) async throws {
        guard let kept = try records.outboxKept(userId: userId, groupId: groupId, outboxId: outboxId) else { return }
        for (workspaceId, stored) in kept.marks { try? await vault.keepMark(workspaceId, stored.mark) }
        let words = Set(kept.cleared.filter { $0.kind != LinksSeen.documentKind }.map { ManageWords.cleared($0.kind) }).sorted()
        guard !words.isEmpty else { return }
        try records.keepUnsaid(userId: userId, groupId: groupId, FamilyRecords.UnsaidEnd(outboxId: outboxId, cleared: words.joined(separator: " ")))
    }

    /*
     * A kept removal that went through with nobody waiting on it: kept to be said, once, if the member list read since no
     * longer has them. Its call may have landed long ago, and they were let in again.
     */
    private func sayRemoved(_ removal: KeptRemoval?, _ now: FamilyState?, _ groupId: String, outboxId: String) {
        guard let removal, case .accepted(let view)? = now else { return }
        if view.members.contains(where: { $0.userId.lowercased() == removal.userId }) {
            if removal.landed == true { try? records.dropRemoval(userId: userId, groupId: groupId, of: removal.userId) }
            return
        }
        let words = RemovalWords.removed(removal.first, from: familyName(groupId))
        try? records.keepUnsaid(userId: userId, groupId: groupId, FamilyRecords.UnsaidEnd(outboxId: outboxId, said: words))
        // Not only its own call ends it: a list marking them left does, where they left by themselves.
        try? records.dropRemoval(userId: userId, groupId: groupId, of: removal.userId)
    }

    /* The family synced from inside its turn (`run`, not `sync`, which would wait for this turn), its letting go published. */
    @discardableResult
    func syncInTurn(_ groupId: String) async -> FamilyState? {
        guard let summary = summaries[groupId] else { return nil }
        return await revisedInTurn(summary).state
    }

    /* The same with why it failed, when it did. */
    func revisedInTurn(_ summary: GroupSummary) async -> Revised {
        let revised = await revisedRun(summary)
        if FamilyReleases.letsGo(revised.state) { releases.post(summary.id, revised) }
        return revised
    }

    /* Whether two routes are the same call's: a removal is its person's, whatever plans it ends. */
    static func same(_ route: ChainRoute, _ other: ChainRoute) -> Bool {
        if case .remove(let a, _) = route, case .remove(let b, _) = other { return a.lowercased() == b.lowercased() }
        return route == other
    }

    /*
     * A `grants-due` answer: the grants it names posted, all or none, before the same bytes are
     * sent again. Nil when they went; otherwise what the call came to.
     */
    /* Route 22's cap, as the core cuts a roster call's grants to it (MAX_GRANTS_PER_CALL). */
    static let maxGrantsPerCall = 256

    /* Whether a call's body carried as many grants as fit: owed more, it left the rest for route 22. */
    static func fullOfGrants(_ body: String) -> Bool {
        guard let object = try? JSONSerialization.jsonObject(with: Data(body.utf8)) as? [String: Any],
              let grants = object["grants"] as? [Any] else { return false }
        return grants.count >= maxGrantsPerCall
    }

    /*
     * The grants route 3 says are owed (`due.grants`), filled on route 22 as a grants-due answer's
     * are (the web's fillGrants), after a call that carried a full 256 or landed unseen. `.wiped`
     * when this account turned out not to be in the family any more (route 3, 6 or 22 said
     * not-member: let go of as every removal is). Otherwise best effort, nil: what isn't filled now
     * stays due, for the next call's grants-due. A lost session and a cancelled turn go on as they
     * would anywhere.
     */
    func fillDueGrants(_ groupId: String) async throws -> CallEnd? {
        do {
            let owed = try await api.group(groupId).due?.grants ?? []
            if owed.isEmpty { return nil }
            let identities = try await fetchIdentities(groupId)
            func send(_ some: [[String: String]]) async throws -> CallEnd? {
                let data = try JSONSerialization.data(withJSONObject: ["missing": some])
                do {
                    return try await sendGrants(groupId, CallAnswer(status: 409, code: "grants-due", data: data), identities)
                } catch is CoreError { return .pending(ManageWords.keysUnread) }
            }
            let missing = owed.map { ["workspaceId": $0.workspaceId, "userId": $0.userId.lowercased()] }
            let all = try await send(missing)
            guard all == .pending(ManageWords.keysUnread) else { return all == .wiped ? .wiped : nil }
            // One of them can't be given theirs here (the list doesn't name their new keys yet): the others don't wait for it.
            let people = Dictionary(grouping: missing) { $0["userId"] ?? "" }
            guard people.count > 1 else { return nil }
            for (_, theirs) in people.sorted(by: { $0.key < $1.key }) where try await send(theirs) == .wiped { return .wiped }
            return nil
        } catch {
            if error is CancellationError { throw error }
            if case DriveAPIError.notAuthenticated = error { throw error }
            if case AuthError.sessionEnded = error { throw error }
            if (error as? GroupsAPIError)?.isNotMember == true {
                _ = await removedInTurn(groupId)
                return .wiped
            }
            return nil
        }
    }

    private func sendGrants(_ groupId: String, _ answer: CallAnswer, _ read: [String: MemberIdentity]? = nil) async throws -> CallEnd? {
        guard let rows = answer.detail["missing"] as? [[String: Any]], !rows.isEmpty else { return .pending(ManageWords.grantsDue) }
        let identities = if let read { read } else { try await fetchIdentities(groupId) }
        var owed: [OwedGrant] = []
        for row in rows {
            guard let workspaceId = row["workspaceId"] as? String, let user = row["userId"] as? String,
                  let kem = identities[user.lowercased()]?.identity?.kemPublicKey else { return .pending(ManageWords.keysUnread) }
            owed.append(OwedGrant(workspaceId: workspaceId, userId: user, kemPublicKey: kem))
        }
        let me = try await vault.ownIdentities()
        for attempt in 0 ..< 2 {
            // Asked at each try: the sync between them can bring a list that names this account's new keys.
            let envelope = try await vault.listedIdentity(groupId)
            switch try ledger.grantsBody(me: me, identity: envelope, groupId: groupId, missing: owed) {
            case .grants(let requests):
                for request in requests {
                    let posted = try await api.postGrants(groupId, workspaceId: request.workspaceId, body: request.body)
                    if posted.status == 404, posted.code == "not-member" {
                        _ = await removedInTurn(groupId)
                        return .wiped
                    }
                    guard (200 ..< 300).contains(posted.status) else { return .pending(ManageWords.call(posted, family: familyName(groupId))) }
                }
                return nil
            case .syncFirst, .openFoldersFirst:
                if attempt == 0 { await syncInTurn(groupId) }
            }
        }
        return .pending(ManageWords.grantsDue)
    }

    // MARK: Let them in

    /*
     * Let them in: pinned first-seen from their keys (a changed account is said first; a move in
     * trust is told through `trustMoved`), then in
     * the family's turn any kept admission of theirs is sent before anything new is signed, and
     * only then is a new one staged and sent, signed again over whatever change landed first.
     */
    /*
     * `expected`: the roles Let them in showed (`invitedRoles`). A newly staged admission whose member
     * list gives the newcomer other roles (the invitation or the chain changed since, or its expiry
     * passed) is never written to the outbox nor sent, and is said as changed; nil checks nothing. A
     * kept one that gives others (an earlier Let them in showed those) is dropped unsent, and the one
     * confirmed now is staged in its place.
     */
    public func letIn(_ summary: GroupSummary, _ person: PendingPerson, expected: [GroupRole]? = nil,
                      trustMoved: (@Sendable () async -> Void)? = nil) async throws -> LetIn {
        families[summary.id] = summary.name
        summaries[summary.id] = summary
        // First of all, before anything is asked of the server: whatever becomes of this press, an admission of theirs kept
        // here from an earlier one never goes with roles other than these (sendKept, the next launch's too).
        let me = userId
        try await exclusive(summary.id) { try self.records.confirmRoles(userId: me, groupId: summary.id, person: person.userId, expected) }
        // Pinning them can move trust (a new pin, a followed succession): told before anything else, as the Contacts
        // screen's add is, so whose signatures count is judged again however the admission then ends.
        switch try await vault.addContact(email: person.email, writer: person.userId, firstSeen: "family") {
        case .changed(let change): return .changed(change)
        case .added: await trustMoved?()
        case .already(_, let moved): if moved { await trustMoved?() }
        }
        return try await exclusive(summary.id) {
            do {
                return try await self.letInTurn(summary, person, expected: expected)
            } catch let error as GroupsAPIError where error.isNotMember {
                _ = await self.removedInTurn(summary.id)
                return .wiped
            }
        }
    }

    private func letInTurn(_ summary: GroupSummary, _ person: PendingPerson, expected: [GroupRole]?) async throws -> LetIn {
        let groupId = summary.id
        let first = person.name.split(whereSeparator: \.isWhitespace).first.map(String.init)
        for kept in try records.outboxList(userId: userId, groupId: groupId) {
            switch try await sendKept(groupId, outboxId: kept.outboxId, entry: kept.entry, only: .admit(userId: person.userId.lowercased())) {
            case .other: continue
            // Dropped, overtaken or giving other roles than these: it may have landed with its answer lost, so the member
            // list says whether they are in before anyone says they aren't waiting any more.
            case .stale: if try await !stillWaiting(groupId, person) { return await letInMeanwhile(summary, person, first: first) }
            case .landed: if try await !stillWaiting(groupId, person) { return .landed }
            case .pending(let words): return .pending(words)
            case .refused(let words): return .refused(words)
            case .otherKeys: return .keptOther
            case .wiped: return .wiped
            }
        }
        for _ in 0 ..< 3 {
            switch try await stageAdmit(summary, person, first: first, expected: expected) {
            case .wiped: return .wiped
            case .refused(let words): return .refused(words)
            case .waiting: return .refused(ManageWords.earlierWaiting(summary.name))
            case .unchanged: return .refused(ManageWords.keepsChanging(summary.name))
            case .call(let call):
                switch try await sendKept(groupId, outboxId: call.outboxId, entry: call.entry, only: nil) {
                case .landed: return .landed
                case .stale, .other: if try await !stillWaiting(groupId, person) { return await letInMeanwhile(summary, person, first: first) }
                case .pending(let words): return .pending(words)
                case .refused(let words): return .refused(words)
                case .otherKeys: return .keptOther
                case .wiped: return .wiped
                }
            }
        }
        return .refused(ManageWords.keepsChanging(summary.name))
    }

    /*
     * No longer waiting after this phone's call was overtaken: let in only if the member list
     * accepted afresh names them (another manager may have turned them down instead).
     */
    private func letInMeanwhile(_ summary: GroupSummary, _ person: PendingPerson, first: String?) async -> LetIn {
        switch await syncInTurn(summary.id) {
        case .accepted(let view)?:
            return view.members.contains { $0.userId.lowercased() == person.userId.lowercased() } ? .landed : .refused(ManageWords.notWaiting(first))
        case .wiped?: return .wiped
        case .failed(let words, _)?: return .refused(words)
        default: return .refused(ManageWords.couldntCheck(summary.name))
        }
    }

    private func stillWaiting(_ groupId: String, _ person: PendingPerson) async throws -> Bool {
        try await api.pending(groupId).contains { $0.userId == person.userId.lowercased() }
    }

    /*
     * The admission: staged as every call is (stageCall), with their keys and invitation as route 16
     * serves them now (a row drawn before their account changed and this phone's Continue holds the
     * old ones). Roles are never asked for here: the core applies only what their invitation's
     * signed statement gives on the committed member list (and seals the family's key to a new
     * manager in the same call); one that doesn't check out admits a plain member.
     */
    func stageAdmit(_ summary: GroupSummary, _ person: PendingPerson, first: String?, expected: [GroupRole]? = nil) async throws -> Staged {
        // Never kept when its member list gives them other roles than Let them in showed (`expected`): refused before the outbox write.
        let check: ((StagedCall) throws -> Void)? = expected.map { expected in
            { call in
                if !Self.gives(call.body, to: person.userId, exactly: expected) {
                    throw StageRefused(words: ManageWords.invitationChanged(first))
                }
            }
        }
        return try await stageCall(summary, check: check) { _, revision, kems in
            guard let now = try await self.api.pending(summary.id).first(where: { $0.userId == person.userId.lowercased() }) else {
                throw StageRefused(words: ManageWords.notWaiting(first))
            }
            guard let served = now.identity else { throw StageRefused(words: ManageWords.keysUnread) }
            let identities = now.invitation == nil ? [:] : try await self.fetchIdentities(summary.id)
            let me = try await self.vault.ownIdentities()
            let envelope = try await self.vault.currentIdentityEnvelope()
            // The clock read here, in the family's turn after every sync and key opening, right before the core judges the expiry.
            let invitation = Self.admitInvitation(now, identities: identities, now: Self.nowSeconds)
            return try self.ledger.admitBody(me: me, identity: envelope, groupId: summary.id,
                                             expectedRevision: revision, userId: person.userId.lowercased(), served: served, roles: [],
                                             invitation: invitation, kems: kems)
        }
    }

    /*
     * What the handover kept here learns from one of its calls ending, before the entry goes (Codex #285 round 8):
     * billing's call to them ending means the handover was staged, whatever its marker said (one that couldn't be
     * written after the entry was kept), so finishHandover never signs billing again; its step down refused for good
     * ends the handover there, both still organizers, Finish handing over to {first} the person's to press.
     */
    private func handoverHears(_ end: CallEnd, groupId: String, outboxId: String, route: ChainRoute?) throws {
        guard let handover = try records.handover(userId: userId, groupId: groupId) else { return }
        let operation = try records.outboxOperation(userId: userId, groupId: groupId, outboxId: outboxId)
        if !handover.staged, operation == RoleOperation.billingTo.rawValue, case .member(let about)? = route, about.lowercased() == handover.to {
            try records.markHandover(userId: userId, groupId: groupId, to: handover.to, staged: true)
        }
        if case .refused = end, operation == RoleOperation.stepDown.rawValue {
            try records.clearHandover(userId: userId, groupId: groupId)
        }
    }

    /*
     * An admission held for keys this phone no longer pins (`otherKeys`) whose person no longer waits
     * to join, per reads that answered (Android #281's retireOrphan): in the member list just synced,
     * they joined (`landed`, quiet: the list says it); neither waiting nor a member, they were turned
     * down or went (`stale`, said as an admission that wasn't sent). Nil keeps it held: they still
     * wait (their row offers Drop it and let them in), or a read didn't answer. Definite answers are
     * never swallowed: route 16's not-member and a lost session are thrown, and a sync that let go of
     * the family is `wiped`. Runs in the family's turn.
     */
    private func retireOrphan(_ groupId: String, route: ChainRoute) async throws -> CallEnd? {
        guard case .admit(let person) = route else { return nil }
        let waiting: [PendingPerson]
        do {
            waiting = try await api.pending(groupId)
        } catch {
            if let refused = error as? GroupsAPIError, refused.isNotMember { throw error }
            if case DriveAPIError.notAuthenticated = error { throw error }
            if case AuthError.sessionEnded = error { throw error }
            return nil
        }
        if waiting.contains(where: { $0.userId.lowercased() == person.lowercased() }) { return nil }
        let state = await syncInTurn(groupId)
        switch state {
        case .accepted(let view)?:
            return view.members.contains { $0.userId.lowercased() == person.lowercased() } ? .landed : .stale
        case .wiped?:
            return .wiped
        default:
            if case .failed? = state, let ended = endedBy {
                if case DriveAPIError.notAuthenticated = ended { throw ended }
                if case AuthError.sessionEnded = ended { throw ended }
            }
            return nil
        }
    }

    /*
     * The one staging path of every roster call (the web's stageLocked, Android's stageCall). First
     * the gate: every call kept for the family is sent as it was signed (what each came to kept until
     * the screens say it, keptEnds), and while any is still unresolved nothing new is staged
     * (`waiting`): a new roster would overtake it, and its next resume would drop it as superseded,
     * unseen. Then the chain synced in this turn, the head the server serves checked against it
     * (a change between the two: synced again), the settings read afresh, every member's ML-KEM key,
     * and `build` given the head's revision; the group key's seal opened when the core asks. The
     * call is kept before anything is sent (`kept` hears it, after the put). A sync that fails is a
     * refusal or the lost session, never a landing or an absence. Members' new keys go on the list before it (`listNewKeys`),
     * unless the call takes them itself (`listsKeys`).
     */
    /* Tests: runs right after a staged call is written to the outbox, as a process stopped there (throw to stop). */
    @TaskLocal static var afterKeeping: (@Sendable () throws -> Void)?

    func stageCall(_ summary: GroupSummary, operation: RoleOperation? = nil, listsKeys: Bool = false, check: ((StagedCall) throws -> Void)? = nil,
                   kept: (() throws -> Void)? = nil,
                   build: (FamilyView, UInt64, [String: String]) async throws -> RosterCall) async throws -> Staged {
        try await stageOver(summary, operation: operation, listsKeys: listsKeys, check: check, kept: kept) { view, revision, identities in
            try await build(view, revision, Self.kems(identities))
        }
    }

    /* The ML-KEM keys of one answer of route 6, by lowercase user id. */
    static func kems(_ identities: [String: MemberIdentity]) -> [String: String] {
        identities.compactMapValues { $0.identity?.kemPublicKey }
    }

    /* A 401 the sync met is the lost session, thrown: never a refusal said on the page. */
    func lostSession(_ state: FamilyState?) throws {
        guard case .failed? = state, let ended = endedBy else { return }
        if case DriveAPIError.notAuthenticated = ended { throw ended }
        if case AuthError.sessionEnded = ended { throw ended }
    }

    /* `stageCall` for a build that needs more of the members than those keys: the one answer of route 6 this call is made from. */
    func stageOver(_ summary: GroupSummary, operation: RoleOperation? = nil, listsKeys: Bool = false, check: ((StagedCall) throws -> Void)? = nil,
                   kept: (() throws -> Void)? = nil,
                   build: (FamilyView, UInt64, [String: MemberIdentity]) async throws -> RosterCall) async throws -> Staged {
        let groupId = summary.id
        summaries[groupId] = summary
        families[groupId] = summary.name
        for call in try records.outboxList(userId: userId, groupId: groupId) {
            let end = try await sendKept(groupId, outboxId: call.outboxId, entry: call.entry, only: nil, saysLater: true)
            if end == .wiped { return .wiped }
        }
        if try !records.outboxList(userId: userId, groupId: groupId).isEmpty { return .waiting }
        refusals[groupId] = nil
        // Refused with nothing definite said: a removal waits for the next open, never ends by it.
        func notYet(_ words: String) -> Staged {
            refusals[groupId] = .notYet
            return .refused(words)
        }
        // The family key's version opened here: another manager may change it before the next round.
        var openedKey: UInt64?
        var listed = listsKeys
        for _ in 0 ..< 5 {
            let state = await syncInTurn(groupId)
            try lostSession(state)
            guard case .accepted(let view)? = state else {
                switch state {
                case .wiped?: return .wiped
                case .failed(let words, _)?: return notYet(words)
                default: return notYet(ManageWords.couldntCheck(summary.name))
                }
            }
            // The head, this account's pins and the members' keys, asked for together: none needs another's answer,
            // and each round trip one after another is what a person waits on. The head decides first.
            async let pinRead = vault.familyPin(groupId)
            async let identitiesRead = fetchIdentities(groupId)
            let (head, due) = try await api.headAndDue(groupId)
            guard let version = head.version, let revision = head.revision, let keyVersion = head.groupKeyVersion else { return notYet("Something went wrong. Try again in a moment.") }
            // A change landed between the sync and the head read: synced again before anything is signed.
            if version != view.rosterVersion || keyVersion != view.groupKeyVersion { continue }
            _ = try await pinRead
            let identities = try await identitiesRead
            let owing = manages(view) ? try GroupDetail.managersDue(due) : nil
            let newKeys = listed ? [] : owing.map { newKeysCalls(groupId, $0) } ?? []
            if !newKeys.isEmpty {
                let stop = try await listNewKeys(summary, newKeys)
                // What that call came to isn't this one's answer.
                refusals[groupId] = nil
                switch stop {
                case .wiped?: return .wiped
                case .waiting?: return .waiting
                case .again?: continue
                case nil:
                    listed = true
                    continue
                }
            }
            // Whatever comes of this call, whoever Continue is for is known from the very list and keys it is made from.
            if owing != nil { try lookForUnlinked(groupId, view, identities) }
            if !listsKeys, let owing, case let asked = heldUpBy(groupId, owing), !asked.isEmpty {
                let words = try await changedWords(groupId, asked)
                refusals[groupId] = .continueFirst
                return .refused(words)
            }
            let staged: RosterCall
            do {
                defer { vault.linksSeen.raise(ledger.linksReadHere()) }
                staged = try await build(view, revision, identities)
            } catch let refused as StageRefused {
                return .refused(refused.words)
            } catch let error as CoreError {
                switch FamilyWords.message(of: error) {
                case ManageWords.unchanged, ManageWords.keysUnchanged: return .unchanged
                // It seals to somebody whose new keys the list doesn't name, and can't before Continue, or their removal.
                case ManageWords.notListed where owing != nil:
                    let changed = Set(Self.changedKeys(owing))
                    guard try removing(groupId).isDisjoint(with: changed) else { return .waiting }
                    let asked = accountsChanged(groupId).sorted()
                    guard !asked.isEmpty else { return .refused(FamilyWords.error(error)) }
                    refusals[groupId] = .continueFirst
                    return .refused(try await changedWords(groupId, asked))
                default: return .refused(FamilyWords.error(error))
                }
            }
            switch staged {
            case .staged(let call):
                if let owing {
                    let waited = Self.keepsWaiting(owing, call)
                    let asked = waited.isEmpty ? [] : accountsChanged(groupId, owing, of: waited)
                    if !asked.isEmpty {
                        let words = try await changedWords(groupId, asked)
                        refusals[groupId] = .continueFirst
                        return .refused(words)
                    }
                    if !waited.isEmpty { return notYet("Something went wrong. Try again in a moment.") }
                }
                // Judged before anything is written: a call `check` refuses is never kept, so no later resume sends it.
                do {
                    try check?(call)
                } catch let refused as StageRefused {
                    return .refused(refused.words)
                }
                // What it does first, so no entry is ever kept without it.
                if let operation { try records.outboxNoteOperation(userId: userId, groupId: groupId, outboxId: call.outboxId, operation.rawValue) }
                try records.outboxPut(userId: userId, groupId: groupId, outboxId: call.outboxId, KeptCall(call))
                try Self.afterKeeping?()
                try kept?()
                return .call(call)
            case .syncFirst, .openFoldersFirst:
                continue
            // Asked only by the calls that take members' new keys, which answer it in their own words (newKeysCall).
            case .needsCheck:
                return .refused(ManageWords.accountChanged(nil))
            case .openKeyFirst:
                if openedKey == view.groupKeyVersion { return notYet(ManageWords.noSeal) }
                switch try await openGroupKey(groupId, identities: identities) {
                case .opened: openedKey = view.groupKeyVersion
                // Taken in by the sync at the top of the next round.
                case .later: continue
                case .refused(let words): return notYet(words)
                }
            }
        }
        return notYet(ManageWords.keepsChanging(summary.name))
    }

    /* One kept call let go of whose end is still to be said: `outboxId` is what `dropKeptEnds` lets go of once it is. */
    public struct KeptEnd: Sendable, Equatable {
        public let groupId: String
        public let outboxId: String
        public let route: ChainRoute?
        public let end: CallEnd
        /* Said in these words, whatever its call came to: a folder's document started again empty, or how a removal ended. */
        public var cleared: String?
    }

    /*
     * What the kept calls the resume and the staging gate let go of came to and is still to be said, for this account,
     * read only: kept on this phone until a screen says it (`dropKeptEnds`), so one the session changed under, or the
     * app stopped before, is said by the next look. A store that can't be read throws.
     */
    public func keptEnds() throws -> [KeptEnd] {
        try records.unsaidList(userId: userId).compactMap { kept in
            kept.end.said.map {
                KeptEnd(groupId: kept.groupId, outboxId: kept.end.outboxId, route: $0.route, end: $0.end, cleared: ["cleared", "said"].contains(kept.end.kind) ? kept.end.words : nil)
            }
        }
    }

    /* Lets go of the ends a screen said; one kept since it looked stays. */
    public func dropKeptEnds(_ said: [KeptEnd]) throws {
        for (groupId, ends) in Dictionary(grouping: said, by: \.groupId) {
            try records.dropUnsaid(userId: userId, groupId: groupId, outboxIds: Set(ends.map(\.outboxId)))
        }
    }

    enum GroupKeyOpened {
        case opened
        /* A seal of a later key than the member list's here: another manager changed it since the last sync. */
        case later
        case refused(String)
    }

    /* Route 8's seal opened by the ledger (a first change after a key change); the words when it can't be. */
    func openGroupKey(_ groupId: String, identities: [String: MemberIdentity]) async throws -> GroupKeyOpened {
        let seal: KeySealView
        do {
            seal = try await api.keySeal(groupId)
        } catch let error as GroupsAPIError where error.code == "no-seal" {
            return .refused(ManageWords.noSeal)
        }
        if let chain = acceptedChain(groupId), seal.groupKeyVersion > chain.groupKeyVersion() { return .later }
        guard let sealer = identities[seal.sealerUserId.lowercased()], let keys = sealer.identity,
              let mlDsa = try? base64urlDecode(value: keys.mlDsaPublicKey), let envelope = try? base64urlDecode(value: seal.envelope) else {
            return .refused(ManageWords.keysUnread)
        }
        let holder = try await vault.identityEnvelope(atKeyVersion: seal.holderKeyVersion)
        _ = try ledger.openGroupKey(me: try await vault.ownIdentities(), groupId: groupId,
                                    seal: ServedKeySeal(groupKeyVersion: seal.groupKeyVersion, holderKeyVersion: seal.holderKeyVersion, sealerUserId: seal.sealerUserId,
                                                        rosterVersion: seal.rosterVersion, rosterDigest: seal.rosterDigest, envelope: envelope),
                                    sealerMlDsaPublicKey: mlDsa, sealerHistory: SignerHistory(served: keys.served, links: sealer.links), holder: holder)
        return .opened
    }

    /*
     * An admission kept for keys the newcomer had before their account changed: dropped, so they
     * can be let in again. Only theirs, only held ones; one that doesn't open is left for its notice.
     */
    public func dropKeptAdmission(_ groupId: String, userId person: String) async throws {
        try await dropKeptAdmissions(groupId, of: person, heldOnly: true)
    }

    /* The person's kept admissions deleted in the family's turn: only held ones, or all of them (turned down). */
    private func dropKeptAdmissions(_ groupId: String, of person: String, heldOnly: Bool) async throws {
        try await exclusive(groupId) { try await self.dropKeptAdmissionsInTurn(groupId, of: person, heldOnly: heldOnly) }
    }

    /* The same, from inside the family's turn (`exclusive` isn't reentrant). Any failure throws: nothing is assumed gone. */
    private func dropKeptAdmissionsInTurn(_ groupId: String, of person: String, heldOnly: Bool) async throws {
        let user = userId
        _ = try await vault.familyPin(groupId)
        for kept in try records.outboxList(userId: user, groupId: groupId) {
            let opened: OutboxCall
            do {
                opened = try ledger.outboxOpen(groupId: groupId, outboxId: kept.outboxId, userId: user, entry: kept.entry)
            } catch CoreError.Sealed {
                continue
            }
            let route: ChainRoute
            switch opened {
            case .send(_, let r, _), .landed(_, let r), .superseded(_, let r): if heldOnly { continue } else { route = r }
            case .hold(_, let r, _): route = r
            }
            guard case .admit(let who) = route, who.lowercased() == person.lowercased() else { continue }
            try records.outboxDelete(userId: user, groupId: groupId, outboxId: kept.outboxId)
        }
    }
}

extension Vault {
    /* The identity envelope in use now, as the core signs a manager's calls with it. */
    func currentIdentityEnvelope() async throws -> IdentityEnvelope {
        _ = try await identityKeys()
        guard let identityEnvelope else { throw DriveAPIError.server(500, "Your account’s keys couldn’t be opened. Sign in again.") }
        return identityEnvelope
    }
}

/*
 * The notices a manager's page says, one at a time: a passing one replaces whatever passing one is
 * shown; one that must be read (what a call resumed in the background came to) waits its turn and
 * is never replaced, so none is lost.
 */
public struct NoticeQueue: Sendable, Equatable {
    public struct Notice: Sendable, Equatable, Identifiable {
        public let id: Int
        public let text: String
        public let untilRead: Bool
    }

    public private(set) var shown: Notice?
    private var waiting: [Notice] = []
    private var next = 0

    public init() {}

    private mutating func make(_ text: String, untilRead: Bool) -> Notice {
        next += 1
        return Notice(id: next, text: text, untilRead: untilRead)
    }

    /* A notice that goes by itself: shown now; an until-read one shown is put back first in line. */
    @discardableResult
    public mutating func passing(_ text: String) -> Notice {
        let notice = make(text, untilRead: false)
        if let shown, shown.untilRead { waiting.insert(shown, at: 0) }
        shown = notice
        return notice
    }

    /* A notice that stays until read: behind an until-read one shown, otherwise shown now. */
    public mutating func untilRead(_ text: String) {
        let notice = make(text, untilRead: true)
        if let shown, shown.untilRead { waiting.append(notice) } else { shown = notice }
    }

    /* The shown notice read or closed: the next one waiting, if any. */
    public mutating func dismiss() { shown = waiting.isEmpty ? nil : waiting.removeFirst() }

    /* A passing notice's time is up: only if it is still the one shown. */
    public mutating func expire(_ id: Int) {
        guard let shown, shown.id == id, !shown.untilRead else { return }
        dismiss()
    }

    public mutating func clear() {
        shown = nil
        waiting = []
    }
}

/*
 * Each family's manager lists as loads numbered as they start: an answer of a load begun before
 * the last one started (a refresh answered after a cancel's own reload) is dropped.
 */
/*
 * Whose role change runs on the family page (one at a time), as the session's: a change begun
 * before a reset (sign-out, another account, the same account's session adopted in place) never
 * leaves the next session's menus disabled, and its late end never clears the next one's, nor a later change of the same person's.
 */
public struct RoleChanges: Sendable, Equatable {
    public struct Token: Sendable, Equatable { let number: UInt64 }

    public private(set) var busy: String?
    private var began: UInt64 = 0

    public init() {}

    /* The change of `member` begins; nil while another runs. */
    public mutating func begin(_ member: String) -> Token? {
        guard busy == nil else { return nil }
        busy = member.lowercased()
        began &+= 1
        return Token(number: began)
    }

    /* The change `token` began ended: only its own. */
    public mutating func end(_ token: Token) {
        if token.number == began { busy = nil }
    }

    /* The session ended or was replaced: nothing runs any more as far as the page goes. */
    public mutating func reset() {
        busy = nil
        began &+= 1
    }
}

public struct ManagedLoads: Sendable, Equatable {
    private var latest: [String: UInt64] = [:]
    public init() {}

    public mutating func begin(_ groupId: String) -> UInt64 {
        latest[groupId.lowercased(), default: 0] += 1
        return latest[groupId.lowercased()]!
    }

    public func admits(_ groupId: String, _ load: UInt64) -> Bool { latest[groupId.lowercased()] == load }

    /* The load or change begun last, for a read that begins none of its own: it is admitted only while nothing began since. */
    public func current(_ groupId: String) -> UInt64? { latest[groupId.lowercased()] }

    /* Who waits is read by the lists' loads and for the count in Files: of two reads, the one begun later is kept, whichever lands last. */
    private var reads: [String: (begun: UInt64, landed: UInt64)] = [:]

    public mutating func beginRead(_ groupId: String) -> UInt64 {
        reads[groupId.lowercased(), default: (0, 0)].begun += 1
        return reads[groupId.lowercased()]!.begun
    }

    /* Whether this read's answer is kept: not once a read begun after it landed. */
    public mutating func lands(_ groupId: String, read: UInt64) -> Bool {
        guard let seen = reads[groupId.lowercased()], read > seen.landed else { return false }
        reads[groupId.lowercased()]!.landed = read
        return true
    }

    public mutating func reset() {
        latest = [:]
        reads = [:]
    }

    public static func == (a: ManagedLoads, b: ManagedLoads) -> Bool {
        a.latest == b.latest && a.reads.mapValues(\.begun) == b.reads.mapValues(\.begun) && a.reads.mapValues(\.landed) == b.reads.mapValues(\.landed)
    }
}
