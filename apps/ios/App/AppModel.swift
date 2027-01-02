import Foundation
import HushOSKit
import Observation
import UIKit

/*
 * Who is signed in and the vault that opens their drive. The session lives in
 * the shared keychain so the Files extensions see the same one; signing in
 * registers the Files location for that account (replacing another account's)
 * and signing out removes it. Links that open the app wait here until someone is
 * signed in to act on them.
 */
@Observable
@MainActor
final class AppModel {
    /* `locked`: signed in, and nothing of the account is open until the phone's check (AppLock). */
    enum State: Equatable { case checking, signedOut, signedIn, locked, deleted }

    /* The simulator talks to the dev server on this Mac; a real phone talks to production unless the person changes it. */
    #if targetEnvironment(simulator)
    static let defaultOrigin = "http://localhost:5173"
    #else
    static let defaultOrigin = "https://hushos.com"
    #endif

    /*
     * An open search closes before either of these changes, never in a `willSet`: closing it draws at once, so there
     * SwiftUI would read the old value after being told of the change, and the new one would never show.
     */
    private(set) var state: State {
        get { currentState }
        set {
            if currentState == .signedIn, newValue != .signedIn { OpenSearch.close() }
            currentState = newValue
        }
    }
    private var currentState: State = .checking
    private(set) var user: SessionUser?
    private(set) var vault: Vault? { didSet { PhotoBackup.use(vault) } }
    /* The account this model shows (user id and server), to notice a sign-in to another one from the Files sheet. */
    private var owner: AccountOwner? {
        get { currentOwner }
        set {
            if state == .signedIn, newValue != currentOwner { OpenSearch.close() }
            currentOwner = newValue
        }
    }
    private var currentOwner: AccountOwner?
    /* Whose drive the signed-in screens show: they are made afresh for another account, never adopted (RootView). */
    var shownOwner: AccountOwner? { owner }
    var origin: String = SharedKeychain.config?.origin ?? AppModel.defaultOrigin
    /* The last address signed in with, so a sign-in after the session ended starts filled; out of backups (the defaults are not). */
    var lastEmail = LastEmail.load() ?? UserDefaults.standard.string(forKey: "lastEmail") ?? "" {
        didSet { LastEmail.save(lastEmail) }
    }
    /* A link that opened the app; acted on once signed in (or right away if already). */
    var pendingLink: URL? { didSet { if pendingLink != nil { linkTapped = .now } } }
    private(set) var linkTapped = ContinuousClock.now
    /* This phone was removed from the account on another device: sign-in says so, until someone signs in. */
    var removedNotice = false
    /*
     * Where the check of an ended session stands. "You've been signed out" waits for `kept`: while
     * the server is asked whether this phone was removed it says nothing, and a removal shows only
     * "This iPhone was removed" (sign-in), never the alert over it.
     */
    enum SessionCheck { case none, checking, kept }
    var sessionCheck: SessionCheck = .none
    private var checkingRemoval = false
    /* Bumped as every sign-in starts: a removal check answered after it clears nothing. */
    private var signInGeneration = 0
    /* Sign-ins under way: each does a wipe still owed as it claims the phone, and none is begun beside it (`checkAccountOnce`). */
    private var signingIn = 0
    /* A removal wipe under way: a sign-in waits for it, so the wipe never takes the new session. */
    private var wiping: Task<Void, Never>?

    /* The server's host, for "Signing in to …" when it isn't HushOS's own. */
    var selfHostedName: String? {
        guard origin != AppModel.defaultOrigin else { return nil }
        return URL(string: origin)?.host() ?? origin
    }

    /*
     * The stored session's drive, or sign-in (SessionLaunch). One the server last said is signed in opens what is on the phone
     * at once, as a start without a network does, and is asked about behind it: a connection that takes a request and never
     * answers held a blank screen for the whole wait. A suspended one is asked about first, for a few seconds. The drive only
     * shows with a vault in hand: a session that went out meanwhile is looked at again.
     */
    func start() async {
        defer { if state != .locked, let url = deferredSignup { deferredSignup = nil; open(url) } }
        // Installed again: what the deleted HushOS left in the keychain is a wipe owed. While that can't be told, nobody is signed in.
        // Waited for only then: a stored session is decided before the window begins to appear (`RootView.appearing`).
        if NewInstallation.unsettled { guard await NewInstallation.settle() else { state = .signedOut; return } }
        // A wipe an earlier run began or put off, or that one: before anything opens.
        if let owed = AccountStore.shared.owed() {
            let removed = SharedKeychain.session.map { SessionVerdicts.of($0) == .removed } ?? false
            switch await wipe(owed) {
            case .wiped: return removedNotice = removed
            case .deferred: return
            case .replaced: break
            }
        }
        while true {
            switch await SessionLaunch.decide(stored: { SharedKeychain.session }, check: { try await Auth.checkSession($0, within: $1) }) {
            case .signIn(let session):
                guard let session else { state = .signedOut; return }
                lastOwner = AccountOwner(session)
                sessionLost(ended: session)
                // Whatever this phone's own change of keys keeps quiet, a launch ends somewhere.
                if state == .checking {
                    declinedToken = session.token
                    state = .signedOut
                }
                return
            case .wipe(let session):
                guard SharedKeychain.session == session else { continue }
                switch await wipe(OwedWipe(session)) {
                case .wiped: return removedNotice = true
                // Sign-in, and tried again on coming back to the front or at the next launch.
                case .deferred: return
                // Files stored another session first: that one's drive.
                case .replaced: continue
                }
            case let .open(session, user, device):
                switch await SessionLaunch.claim(session) {
                case .changed: continue
                // Nothing opens beside what another account left, or while whose it is can't be told: sign-in, and the
                // stored session's drive is tried again on coming back to the front or at the next launch.
                case .refused:
                    lastOwner = AccountOwner(session)
                    state = .signedOut
                    return
                case .mine: break
                }
                if (try? AppLock.shared.requireOpen()) == nil {
                    self.owner = AccountOwner(session)
                    state = .locked
                    askWhileLocked()
                    return
                }
                guard let user else {
                    guard openDrive(as: SessionUser(id: session.userId, name: "", email: LastEmail.placeholder(for: session, verdict: SessionVerdicts.of(session)), credentialVersion: 0, role: "member")) else { continue }
                    if SessionVerdicts.of(session) == .good { Task { await sessionWatch.ask(session) } } else { sessionWatch.keep(session) }
                    return
                }
                guard enter(session, user, device) else { continue }
                return
            }
        }
    }

    /* `session` as the server just said it is: its drive. False, and nothing done, when it isn't the stored one in use any more. */
    private func enter(_ session: SharedKeychain.Session, _ user: SessionUser, _ device: SessionDevice?) -> Bool {
        guard SharedKeychain.sessionInUse == session else { return false }
        guard signedIn(user, byHand: false) else { return false }
        // A session from before devices describes this phone and gets its key.
        if let device { Task { try? await Auth.registerDevice(if: device, as: session, email: user.email) } }
        return true
    }

    /* Whether the session in use still stands, asked until the server answers (SessionWatch). */
    @ObservationIgnored private var sessionWatch: SessionWatch!

    init() {
        SharedKeychain.onMove { Task { await PhotoCarrier.shared.stopOthers() } }
        // Files may have done so while the app wasn't running.
        Task { await PhotoCarrier.shared.stopOthers() }
        sessionWatch = SessionWatch(.init(
            check: { try await Auth.checkSession($0, within: SessionVerdicts.of($0) == .suspended ? SessionLaunch.patience : 20) },
            stored: { SharedKeychain.session },
            signIns: { [weak self] in self?.signInGeneration ?? 0 },
            editorOpen: { [weak self] in self?.driveStore?.editorOpen == true },
            locked: { [weak self] in self?.state == .locked },
            stands: { [weak self] session, user, device in
                self?.stands(session, user, device)
            },
            ended: { [weak self] session in
                // Over for good while the drive shows what a 401 did: "You've been signed out", whose Sign in closes the drive.
                // Behind the lock nothing is open: the start after the check follows it. A removal wipes (`removed`).
                guard let self, state != .locked, state != .signedIn || driveStore?.error != DriveStore.sessionEnded || SessionVerdicts.of(session) != .ended else { return }
                sessionLost(ended: session)
            },
            removed: { [weak self] session in await self?.forgetRemoved(session) },
            // Files stored another session while the launch's question was out: followed as coming back on screen follows it.
            replaced: { [weak self] _ in Task { await self?.checkAccount() } }
        ))
        // New recovery words on screen, or a change of keys on its way: the lock waits for the person to be done with them.
        _ = AppLock.shared.keepsWork { [weak self] in await self?.ownChange.mutesSessionEnd != true }
        // An editor away while the screens are rebuilt (an unfold): it is there again in a moment, and answers for its work itself.
        _ = AppLock.shared.keepsWork { [weak self] in await self?.driveStore?.editorParked != true }
        AppLock.shared.onChange { [weak self] state in Task { @MainActor in self?.lockSays(state) } }
        accountChecks = OneAtATime { [weak self] in await self?.checkAccountOnce() }
        NetworkWatch.shared.observe { [weak self] online in
            if online { Task { @MainActor [weak self] in await self?.sessionWatch.again() } }
        }
    }

    /*
     * The server said the session stands. The drive that shows goes on, a 401 that something in front of the server answered
     * taken back. One closed meanwhile for want of an answer opens again, unless someone is on their way in or making an account.
     */
    private func stands(_ session: SharedKeychain.Session, _ user: SessionUser, _ device: SessionDevice?) {
        guard SharedKeychain.sessionInUse == session else { return }
        let signIns = signInGeneration
        if state == .signedIn, vault?.api.session == session {
            confirmed(user, at: session.origin, of: session)
            if let device { Task { try? await Auth.registerDevice(if: device, as: session, email: user.email) } }
            if driveStore?.error == DriveStore.sessionEnded { driveStore?.error = nil }
            sessionCheck = .none
        }
        Task {
            if nobodyComesIn, await SessionLaunch.claim(session) == .mine, nobodyComesIn, signIns == signInGeneration {
                declinedToken = nil
                _ = enter(session, user, device)
            }
            await BackgroundTransfers.shared.pump()
        }
    }

    /* Sign-in shows, and nobody is on their way through it. */
    private var nobodyComesIn: Bool { state == .signedOut && wiping == nil && pendingStep == nil && !recovering && !signingUp && !creatingAccount }

    /* A sign-up link that arrived while `start` was still checking the stored session. */
    private var deferredSignup: URL?

    /* The stored session `start` last found ended, so `checkAccount` only follows a new one. */
    private var declinedToken: String?

    /*
     * A sign-in stopped at the account's second step (docs/two-step-design.md 4): the step screen is
     * on the sign-in stack until it is answered, given up, or over. What the password opened waits
     * in it, in memory only.
     */
    private(set) var pendingStep: PendingSignIn?
    /* Why the last step went back to the password, in the server's words; sign-in shows it once. */
    var stepNotice = ""

    /*
     * This phone's own rotation, from the request that ends its session to the sign-in after the new
     * words (HushOSKit's OwnChange): while it mutes, nothing signs the app out from under the words,
     * and the words' check is recorded at the sign-in that is theirs.
     */
    var ownChange = OwnChange()

    /*
     * Returns whether the app is signed in: false when the account asked for its second step. With
     * `stepLater` the step is not shown and nothing changes (the caller still has something on screen
     * that the step screen would replace, and signs in again when it is done).
     */
    @discardableResult
    /* `holding`: new recovery words this phone still has in memory, which answer a second step that names them (`Auth.signInHolding`). */
    func signIn(email: String, password: String, by: SignInBy, stepLater: Bool = false, holding: (phrase: String, recoverySalt: String)? = nil) async throws -> Bool {
        removedNotice = false
        signInGeneration += 1
        signingIn += 1
        defer { signingIn -= 1 }
        await wiping?.value
        let previous = AccountStore.shared.owner()
        // The session is stored only once signed in; another account's data goes then (AccountStore.claim).
        let taken = if let holding {
            try await Auth.signInHolding(origin: origin, email: email, password: password, phrase: holding.phrase, recoverySalt: holding.recoverySalt, by: by)
        } else {
            try await Auth.startSignIn(origin: origin, email: email, password: password, by: by)
        }
        switch taken {
        case .signedIn(let user):
            await anotherAccount(since: previous)
            signedIn(user)
            return true
        case .step(let pending):
            if !stepLater { awaitStep(pending) }
            return false
        }
    }

    /*
     * The account asks for its second step. Signed out, the step screen goes on the sign-in stack.
     * Signed in, this is the sign-in after this phone's own password change or rotation: the server
     * ended every session with it, so the app goes to sign-in as it does when a session ends (the
     * address filled, what the phone holds kept) and asks for the step there.
     */
    private func awaitStep(_ pending: PendingSignIn) {
        if state == .signedIn {
            sessionClosed()
            if let email = user?.email, !email.isEmpty { lastEmail = email }
            lastOwner = owner
            // The session on screen, never one that Files stored since.
            if SharedKeychain.session == vault?.api.session { SharedKeychain.delete(SharedKeychain.sessionAccount) }
            user = nil
            vault = nil
            owner = nil
            state = .signedOut
        }
        if lastEmail.isEmpty { lastEmail = pending.email }
        stepNotice = ""
        pendingStep = pending
        // Left unanswered, the step and what the password opened are dropped six minutes after it arrived, on the clock
        // since boot (`PendingSignIn.dropIn`): the date on the phone, right or wrong, has no say in it.
        let token = pending.challenge.token
        Task { [weak self] in
            try? await Task.sleep(for: max(.zero, pending.dropIn()), clock: .continuous)
            guard let self, self.pendingStep?.challenge.token == token else { return }
            self.cancelStep(StepWords.over)
        }
    }

    /*
     * The step's answer: on a right one the app is signed in, as a sign-in without a step leaves it.
     * `sending` is what the press returned: a passkey or security key is asked here, by the system's
     * sheet, and `made` hears the answer before it goes (a lost reply sends the same one again).
     */
    func answerStep(_ sending: StepSending, made: (StepAnswer) -> Void = { _ in }) async throws {
        guard let pending = pendingStep, pending.dropIn() > .zero else { throw StepError.refused(.expired, StepWords.over) }
        signInGeneration += 1
        signingIn += 1
        defer { signingIn -= 1 }
        await wiping?.value
        let previous = AccountStore.shared.owner()
        let user = try await Auth.answerStep(pending, sending: sending, key: PasskeySheet.assert, made: made)
        await anotherAccount(since: previous)
        signedIn(user)
    }

    /*
     * Back to the password: the person chose to start again (no reason), or the step is over (the server's reason).
     * `token` names the step a late answer was for: if that step was already let go (timed out, started again), the
     * answer has nothing to end, and must not end the step that took its place.
     */
    func cancelStep(_ reason: String = "", token: String? = nil) {
        if let token, pendingStep?.challenge.token != token { return }
        stepNotice = reason
        pendingStep = nil
    }

    /*
     * Another account (or the same user id on another server) than the one whose data was on
     * the phone: the queue's transfers were its, and stop. The Files location is replaced by
     * `signedIn` (FilesDomain.register), never reimported: a reimport hands what Files cached
     * for the last account to this one's extension, which would create it in this drive.
     */
    private func anotherAccount(since previous: AccountOwner?) async {
        guard previous != AccountOwner.signedIn else { return }
        await BackgroundTransfers.shared.cancelAll()
        TransferNotices.shared.clear()
    }

    /* False when the stored session isn't one in use (refused since it was made): the launch looks again, or sign-in stays. */
    @discardableResult
    private func signedIn(_ user: SessionUser, byHand: Bool = true) -> Bool {
        guard openDrive(as: user) else { return false }
        // A session the server only just confirmed opens the drive too, with nobody there.
        if byHand { Here.personCame() }
        // Words checked with no session to say so (a rotation's, a reset's): recorded now, if they were this sign-in's.
        // Best effort: unrecorded, they are only asked about again. The server refuses any version but the current one.
        if let session = vault?.api.session, let version = ownChange.signedIn(under: session) {
            Task { try? await Auth.confirmRecovery(recoveryVersion: version, as: session) }
        }
        // The session this sign-in stored, unless Files stored another since: `confirmed` keeps to this server's account.
        confirmed(user, at: origin, of: SharedKeychain.session)
        return true
    }

    /*
     * The stored session's drive on screen, for `user` as far as they are known: only with a vault for it in hand, and with what is
     * on the phone already claimed for it, by its sign-in (`Auth.land`) or by the look at what was stored (`SessionLaunch.claim`).
     */
    private func openDrive(as user: SessionUser) -> Bool {
        let instead = byPassword
        guard let session = SharedKeychain.sessionInUse, AccountStore.shared.owner() == AccountOwner(session) else { return false }
        // A step left waiting (answered now, or passed over by a sign-in from the Files sheet) is done with.
        pendingStep = nil
        stepNotice = ""
        sessionCheck = .none
        lastOwner = nil
        // The queue opens its own vault from the keychain until the drive hands it the new one.
        BackgroundTransfers.shared.vault = nil
        self.user = user
        owner = AccountOwner.signedIn
        // Decrypted copies this process kept for another account go before this one opens anything, and before its
        // vault is made: a claim ends the copies' session, and a vault keeps to the session it was made in.
        TemporaryCopies.claim(owner)
        vault = Vault.fromKeychain()
        guard vault != nil else { return false }
        // A new account (or a recovery) whose words this phone made and nobody checked yet: they come before the drive.
        wordsWaiting = WordsWaiting.isWaiting(for: user.id)
        state = .signedIn
        if instead || resume?.owner != owner { resume = nil }
        if instead {
            byPassword = false
            // One that came while it was locked (`start` isn't on this way).
            if let url = deferredSignup { deferredSignup = nil; open(url) }
            NoticeCenter.shared.lockOff()
            NoticeCenter.shared.show("App lock is off now. Turn it on again in Settings.")
        }
        return true
    }

    /* The server at `origin` said who `session` is: said good, and the address kept for it, only while it is that account's (`SessionVerdicts.confirm`). */
    private func confirmed(_ user: SessionUser, at origin: String, of session: SharedKeychain.Session?) {
        self.user = user
        if !user.email.isEmpty { lastEmail = user.email }
        SessionVerdicts.confirm(user, at: origin, for: session)
        if let owner { Task { await FilesDomain.register(for: owner) } }
        // Notifications this account turned on here: the token again, in case iOS replaced it, then what no push showed.
        Task {
            await PhonePush.shared.refresh()
            await PhonePush.shared.catchUp()
        }
    }

    /*
     * Back on screen: someone may have signed in from the Files sheet meanwhile (the same
     * account after its session ended, another account, or anyone while the app showed
     * sign-in), or the session went. `SessionChange` decides; the same account's new session
     * is adopted in place, another account's start stops the last one's queue and notices.
     */
    func checkAccount() async { await accountChecks.run() }

    /*
     * One at a time (`accountChecks`): coming back on screen, a session's end that names one no longer stored, and the session
     * question's report that Files stored another (`SessionWatch`, `replaced`) can all ask, and two at once each forgot the last session, so one could end the vault the other went on to install.
     */
    @ObservationIgnored private var accountChecks: OneAtATime!

    /* A phone removed from the account loses what it kept, locked or not: asked here too, since nothing else asks behind the lock. */
    private func askWhileLocked() {
        guard wiping == nil, let session = SharedKeychain.session else { return }
        Task { await sessionWatch.ask(session) }
    }

    private func checkAccountOnce() async {
        // Files may have replaced the session, or heard it refused: nothing waits for the server's answer.
        await PhotoCarrier.shared.stopOthers()
        if state == .signedOut { guard await NewInstallation.settle() else { return } }
        if state == .locked { return askWhileLocked() }
        guard state == .signedIn || state == .signedOut, wiping == nil else { return }
        if state == .signedOut, let owed = AccountStore.shared.owed() {
            guard signingIn == 0, await wipe(owed) == .replaced else { return }
        }
        let shown = state == .signedIn ? vault?.api.session : nil
        let change = SessionChange.decide(shown: shown, last: owner ?? lastOwner, stored: SharedKeychain.session, declined: declinedToken)
        // The last session's family sync, ledger keys and vault go before anything follows the new one, and the last
        // session is closed as a sign-out closes it (its late syncs delete nothing, its downloads write nothing), the same
        // account's new session (`adopt`) included.
        change.forgetLastSession()
        switch change {
        case .none:
            // Heard of while the app was away (Files met a 401): over, the drive closes now; suspended, the server is asked.
            // Else what is still unanswered is asked again.
            if let shown, !ownChange.mutesSessionEnd, driveStore?.error != DriveStore.sessionEnded, let verdict = SessionVerdicts.of(shown), verdict != .good {
                switch verdict {
                case .removed: await forgetRemoved(shown)
                case .ended: sessionWatch.end(shown)
                default: await settle(shown)
                }
            } else {
                Task { await sessionWatch.again() }
            }
            return
        case .adopt:
            // The drive takes the new session (DriveStore.adopt, through MainView) and keeps what it shows, with the
            // account as the new session describes it. No vault for it, or a session already over: start again instead.
            guard let next = Vault.fromKeychain() else { break }
            let check = try? await Auth.checkSession(next.api.session)
            // Read again after the wait: another session stored since is followed instead, and this one may be out.
            guard SharedKeychain.session == next.api.session else { return await checkAccountOnce() }
            // Ended meanwhile (a sign-out, a session lost): never installed; looked at again with a vault that stands.
            guard next.copySession.stands else { return await checkAccountOnce() }
            if SharedKeychain.sessionInUse == nil { break }
            if case let .signedIn(fresh, _)? = check { setUser(fresh) } else { sessionWatch.keep(next.api.session) }
            vault = next
            if let owner { await FilesDomain.register(for: owner) }
            return
        case .another:
            await BackgroundTransfers.shared.cancelAll()
            TransferNotices.shared.clear()
            // The last account's address fills nothing of the next one's (LastEmail.placeholder keeps to its own account).
            lastEmail = ""
        case .restart:
            break
        }
        // Another account, or a start over: the shown session ended.
        sessionClosed()
        user = nil
        vault = nil
        self.owner = nil
        state = .checking
        await start()
    }

    /* The account shown before the app went to sign-in (a session that ended), whose queue and notices may still be here. */
    private var lastOwner: AccountOwner?

    /*
     * The signed-in screens' store, while there is one: every end of the session (sign-out, deletion,
     * a lost session) resets its families and cancels their work in flight (DriveStore.resetFamilies).
     * Tied to these transitions only: a view leaving the screen (a file opened full screen) is no end.
     */
    @ObservationIgnored weak var driveStore: DriveStore? {
        didSet { driveStore?.editorLeft = { [weak self] in self?.sessionWatch.editorLeft() } }
    }

    /* The lock screen is over the drive, or about to be. */
    private(set) var shut = false

    /* The app lock's (AppLock): told of each change, and looked at as the app comes back. */
    func lockSays(_ lock: AppLock.State) {
        shut = ![.off, .open].contains(lock)
        if shut { Here.shared.ended() }
        switch lock {
        case .locked: lockedAway()
        case .open, .off:
            // A sign-in in the check's place opens the drive itself.
            // A wipe that takes the lock with it goes on by itself.
            guard state == .locked, !byPassword, wiping == nil else { break }
            state = .checking
            Task { await start() }
        case .covered, .unknown: break
        }
        LockWindow.look()
    }

    /* Locked: what was open goes as at the end of a session, and nothing on the phone is touched. */
    private func lockedAway() {
        guard state == .signedIn else { return }
        resume = Resume(owner: owner, tab: tab, editor: driveStore?.keptAtLock)
        driveStore?.lockedAway = true
        sessionClosed(locked: true)
        vault = nil
        state = .locked
        // What UIKit shows by itself (a share sheet) names a file too.
        for case let scene as UIWindowScene in UIApplication.shared.connectedScenes {
            for window in scene.windows where window.windowLevel == .normal { window.rootViewController?.dismiss(animated: false) }
        }
    }

    /* Where the person was as the app locked, for the same account alone: their tab, and an editor that was open. */
    struct Resume { let owner: AccountOwner?, tab: MainTab, editor: DriveStore.KeptEditor? }
    @ObservationIgnored var resume: Resume?
    @ObservationIgnored var tab = MainTab.home

    /* "Use your password" on the lock screen: sign-in in its place, until Cancel or a sign-in. */
    private(set) var byPassword = false

    /* What could not be put away: the lock waits for it, or the person lets it go. */
    func signInInstead() async {
        await AppLock.shared.lock(discarding: true)
        // A change of the account still on its way keeps the drive open: the lock screen stays until that is through.
        guard AppLock.shared.state != .covered else { return }
        lockSays(AppLock.shared.state)
        byPassword = true
        LockWindow.look()
    }

    func backToLock() {
        pendingStep = nil
        stepNotice = ""
        byPassword = false
        lockSays(AppLock.shared.state)
    }

    /* `locked`: what is on its way goes on, as the lock left it (`Vault.close`). */
    private func sessionClosed(locked: Bool = false) {
        // First: no photo is read, sealed or sent for it from here on.
        PhotoBackup.use(nil)
        // Before the vault goes: no download of the session, family or personal, writes again (TemporaryCopies.endAccount).
        TemporaryCopies.endAccount(locked: locked)
        Here.shared.ended()
        // Every zip open in a viewer closes with the session, its downloads and reads stopped and its password wiped:
        // a 401 that keeps the account's files on the phone (no wipe) still leaves nothing of the archive running.
        ArchiveSessions.closeAll()
        // The session's family check goes with it: nothing of it runs for the next one.
        FamilyWalkTasks.cancel()
        // An open editor's text, held for a rebuild of the screens (DriveStore.editorWork), goes with the session.
        driveStore?.editorWork.drop()?.box.forget()
        driveStore?.imageWork.drop()?.box.forget()
        driveStore?.close()
        driveStore?.resetFamilies()
        // What was said of its files and people, notices that stay until read included.
        NoticeCenter.shared.clear(locked: locked)
        // What lands from here on waits for the next drive on screen.
        if let driveStore { BackgroundTransfers.shared.landings.leave(driveStore) }
        // Last, whoever still holds them: the vault answers nobody any more, and the store keeps no name.
        driveStore?.vault.close(locked: locked)
        vault?.close(locked: locked)
        driveStore?.empty()
        driveStore = nil
        signedUpHere = false
    }

    /* The session the account shown leaves with: the one stored, when that is this account's newer one (Files signed in again). */
    private var leaving: SharedKeychain.Session? {
        guard let shown = vault?.api.session else { return nil }
        return SharedKeychain.session.flatMap { AccountOwner($0) == AccountOwner(shown) ? $0 : nil } ?? shown
    }

    /* Everything of the account shown goes from this phone, then its session at the server: never one Files stored meanwhile. */
    func signOut() async {
        guard wiping == nil, let leaving else { return }
        // Before the wipe puts sign-in on screen, which copies the address as it appears: asked for, a sign-out leaves none.
        // A session that ended by itself keeps it (`sessionLost`).
        lastEmail = ""
        // Held from here until the server was told: leaving the app now would suspend it with the token gone from the phone.
        let time = BackgroundTime("sign out")
        let outcome = await AccountWipe.signOut(leaving, wipe: { await wipe(OwedWipe(leaving)) }) { session in
            await Auth.endSession(origin: session.origin, token: session.token)
            await time.end()
        }
        if outcome == .replaced { Task { await checkAccount() } }
    }

    func setUser(_ user: SessionUser) { self.user = user }

    /* After deletion there is nothing left on the server; forget the Files location too, and say so. */
    func deleted() async {
        lastEmail = ""
        // Heard of as a removal meanwhile: that wipe is this one.
        if let wiping { await wiping.value } else if let leaving { _ = await wipe(OwedWipe(leaving)) }
        state = .deleted
    }

    /* On to sign-in, or to the drive of a session Files stored meanwhile; a wipe left owed is tried again. */
    func leaveDeleted() {
        state = .signedOut
        Task { await checkAccount() }
    }

    /*
     * The session is out: back to sign-in with the address filled, Files location left until then. Over because this phone was
     * removed from the account, everything of the account on the phone goes as well, as on sign-out. Only suspended (a 401
     * and no word from the server on the session itself), nothing goes: it stays stored, and is asked about when the network
     * is back, when the app comes to the front, and at the next launch. Its drive opens again if it stands.
     */
    func sessionLost(ended: SharedKeychain.Session? = nil) {
        // A wipe under way ends it itself.
        guard !ownChange.mutesSessionEnd, wiping == nil else { return }
        // The session said to have ended is no longer the one stored (a sign-in since replaced it): nothing of the
        // stored one goes. The account is looked at again instead, which adopts the stored session.
        if let ended, let stored = SharedKeychain.session, stored != ended {
            Task { await checkAccount() }
            return
        }
        if state != .signedOut {
            let unsent = driveStore?.dropUnsent() == true
            sessionClosed()
            if unsent { NoticeCenter.shared.show(DriveStore.stopped, untilRead: true) }
            if let email = user?.email, !email.isEmpty { lastEmail = email }
            lastOwner = owner ?? lastOwner
            user = nil
            vault = nil
            owner = nil
            state = .signedOut
        }
        guard let over = SharedKeychain.session else { return }
        switch SessionVerdicts.of(over) {
        case .ended:
            SharedKeychain.delete(SharedKeychain.sessionAccount)
        case .removed:
            Task { await forgetRemoved(over) }
        default:
            // Coming back on screen never follows it by itself.
            declinedToken = over.token
            sessionWatch.keep(over)
            if SessionVerdicts.of(over) != .suspended {
                // Said to be over by a screen of its own: asked now.
                SessionVerdicts.suspend(over)
                Task { await sessionWatch.again() }
            }
        }
    }

    /*
     * A request just answered 401: the session is suspended, and the server asked at once, on the route that decides. Over,
     * "You've been signed out" is the person's to act on; removed, everything of the account on the phone goes and sign-in says
     * why; still signed in (something in front of the server had answered), the drive goes on. Without an answer it closes to
     * sign-in, nothing on the phone touched, and the question stays open.
     */
    /* `refused`: the session the refused request went under, when known; another one stored since is never suspended for it. */
    func sessionEnded(refused: SharedKeychain.Session? = nil) async {
        // A rotation of this phone's own is under way, or its new words are on screen (ownChange): "You've been signed out" would take them away, and the
        // sign-in that follows them is already planned. The check stays unanswered, so its alert never shows.
        guard !ownChange.mutesSessionEnd else { return }
        // Nor does a sign-out under way, whose session is out from its start, say that the person was signed out.
        guard !checkingRemoval, wiping == nil else { return }
        guard let ended = SharedKeychain.session else {
            sessionCheck = .kept
            return
        }
        // Refused under a session no longer stored (the old vault while another session is adopted): nothing of the stored
        // one is suspended for it; the account is looked at again instead.
        if let refused, refused != ended {
            sessionCheck = .none
            Task { await checkAccount() }
            return
        }
        checkingRemoval = true
        defer { checkingRemoval = false }
        if !SessionVerdicts.isOut(ended) { SessionVerdicts.suspend(ended) }
        await settle(ended)
        sessionCheck = state == .signedIn && SessionVerdicts.of(ended) == .ended ? .kept : .none
    }

    /* A suspended session whose drive shows, asked about: without an answer its drive closes (as the editor over it leaves). */
    private func settle(_ session: SharedKeychain.Session) async {
        // Refused, and Files may have heard it: nothing goes out under it until the answer.
        await PhotoCarrier.shared.stopOthers()
        await sessionWatch.ask(session)
        if state == .signedIn, SharedKeychain.session == session, SessionVerdicts.of(session) == .suspended { sessionWatch.end(session) }
    }

    /*
     * The server said this phone was removed, of `ended`: wiped on that answer, if nothing has changed since it was asked for
     * (SessionWatch: nobody signed in meanwhile). Nothing suspends before `wiping` is set, so a sign-in that starts
     * after finds the wipe and waits for it rather than racing it. One in the Files sheet is held to `SessionLock`.
     */
    private func forgetRemoved(_ ended: SharedKeychain.Session) async {
        guard wiping == nil, Devices.mayForgetRemoved(ended: ended, current: SharedKeychain.session, owner: AccountStore.shared.owner()) else { return }
        switch await wipe(OwedWipe(ended)) {
        case .wiped: removedNotice = true
        case .replaced: Task { await checkAccount() }
        case .deferred: break
        }
    }

    /*
     * The one way an account leaves this phone, on a sign-out, a deletion, a removal (what was copied off the phone before
     * stays where it went) and a wipe still owed, never waiting for the server. Owed first, so one cut short or put off is
     * finished later; then the session is out in every process, the queue stops, and what is on the phone goes under the lock
     * a sign-in in the Files sheet takes too (`AccountWipe`). Sign-ins here wait for `wiping`.
     */
    private func wipe(_ owed: OwedWipe) async -> AccountWipe.Outcome {
        // All of this before anything waits. Already at sign-in (a wipe put off), someone may sign in before this ends: the
        // screens are theirs then.
        let showed = state != .signedOut
        let owing = AccountStore.shared.owe(owed)
        if let leaving = SharedKeychain.session, OwedWipe(leaving) == owed, SessionVerdicts.of(leaving) != .removed { SessionVerdicts.record(.ended, leaving) }
        sessionClosed()
        resume = nil
        FamilySync.forget()
        let wipe = Task { await wipeNow(owed, owing: owing, showed: showed) }
        wiping = Task { _ = await wipe.value }
        let outcome = await wipe.value
        wiping = nil
        return outcome
    }

    private func wipeNow(_ owed: OwedWipe, owing: Bool, showed: Bool) async -> AccountWipe.Outcome {
        await BackgroundTransfers.shared.cancelAll()
        // Refused before (a full disk), written now that the queue's files went.
        let owing = owing || AccountStore.shared.owe(owed)
        func run(_ patience: Duration) async -> AccountWipe.Outcome {
            await AccountWipe.run(owed, patience: patience, locations: { still in await FilesDomain.remove(while: still) }) {
                defer {
                    TransferNotices.shared.clear()
                    // The old session's sync and the ledger keys it held leave memory.
                    FamilySync.forget()
                }
                return AccountWipe.clear()
            }
        }
        var outcome = await run(.seconds(5))
        // Put off with nothing on disk to say so: tried again at once, since nothing would later.
        if outcome == .deferred, !owing { outcome = await run(.seconds(15)) }
        // Not wiped: whose queue and notices may still be here, for another account's session to clear first (SessionChange).
        if state != .signedIn || showed { lastOwner = outcome == .wiped ? nil : owed.owner }
        if showed {
            user = nil
            vault = nil
            owner = nil
            // A start that finds another session stored goes on to it: sign-in never shows, and no other start begins beside it.
            if state != .checking || outcome != .replaced { state = .signedOut }
        }
        return outcome
    }

    /* Universal links, hushos:// links, and hushos://node/<id>: kept until the drive can open them. */
    func open(_ url: URL) {
        switch AppLinks.parse(url, server: origin) {
        // Not over an account being made (it signs in and shows its words as it finishes): this link waits for it.
        // (The guard on each pattern: a `where` binds only to the pattern it follows.)
        case .success(.recover) where creatingAccount, .success(.register) where creatingAccount:
            linkAfterCreating = url
        // Nor over a reset that is under way, or whose new words are on screen with no session: they are in this
        // screen's memory only, and a link that replaced it would be the end of them. It opens once they are saved.
        case .success(.recover) where resetHolds, .success(.register) where resetHolds:
            linkAfterReset = url
        // The emailed reset link opens the reset here, signed in or not.
        case let .success(.recover(token)):
            signingUp = false
            signupLink = nil
            recoveryLink = token
            recovering = true
        // The emailed sign-up link carries sign-up on here, wherever it began. Signed in, it isn't used (the web asks to
        // sign out first), so the link stays good for later.
        case let .success(.register(token)):
            // A link that started the app comes before start() has restored any session: decided once it has, so a
            // signed-in phone never spends the one-use link.
            if state == .checking || state == .locked { deferredSignup = url; return }
            if state == .signedIn {
                let who = user.map { $0.email.isEmpty ? "" : " as \($0.email)" } ?? ""
                NoticeCenter.shared.show("You’re signed in\(who). Sign out to create another account.")
                return
            }
            recovering = false
            recoveryLink = nil
            signupLink = token
            signingUp = true
        default:
            pendingLink = url
        }
    }

    /* A family invitation's link waits for sign-in (it carries its token only in memory, never to disk). */
    var invitationWaiting: Bool {
        guard let pendingLink else { return false }
        switch AppLinks.parse(pendingLink, server: origin) {
        case .success(.join), .success(.incompleteInvite): return true
        default: return false
        }
    }

    /* Forgot your password, in the app: shown over sign-in (or the drive, when the emailed link opens it). */
    var recovering = false
    /* The emailed link's token, until the reset screen trades it for the enrollment. */
    var recoveryLink: String?

    /* What was typed at sign-in, so it isn't typed twice; in memory only. */
    private(set) var recoveryEmail = ""

    func startRecovery(email: String = "") {
        recoveryEmail = email.trimmingCharacters(in: .whitespaces)
        recovering = true
    }

    func recoveryDone() {
        recovering = false
        recoveryLink = nil
        recoveryEmail = ""
        // The reset's words are saved (or the reset was left before it began): a link that waited for them opens now.
        resetReleased()
    }

    /* Create an account, in the app: shown over sign-in (or opened by the emailed link). Never over a signed-in drive. */
    var signingUp = false
    /* The emailed sign-up link's token, until the sign-up screen takes it (SignupFlow.openLink). */
    var signupLink: String?
    /* Signed in with words this phone made that wait to be checked (WordsWaiting): the kit shows before the drive. */
    private(set) var wordsWaiting = false
    /* The account was made here just now: its kit is sign-up's last step. At a later sign-in the kit stands alone. */
    private(set) var signedUpHere = false

    /*
     * When the words waiting were asked for, if they were made here just now: only while the app has stayed in front
     * since are they shown without the phone's check, once. At a later start, or after the app was away, it asks.
     */
    private var phraseMade: Foreground.Stay?
    func takePhraseMade() -> Foreground.Stay? { defer { phraseMade = nil }; return phraseMade }

    func startSignup() { signingUp = true }

    /*
     * A phrase reset from its request until its new words are saved and its screen is done with (`recover`,
     * `recoveryDone`), and a sign-up or reset link that arrived meanwhile, opened after it.
     */
    private(set) var resetHolds = false
    private var linkAfterReset: URL?
    /* Counts each time the reset screen must start over for a link that waited: its identity, so nothing of the reset before it stays on screen. */
    private(set) var recoveryRun = 0

    /* Reset password was pressed: nothing closes or replaces its screen from here (`recover` lets go if the reset fails). */
    func resetBegins() { resetHolds = true }

    private func resetReleased() {
        resetHolds = false
        if let url = linkAfterReset {
            linkAfterReset = nil
            recoveryRun += 1
            open(url)
        }
    }

    /* An account being made (createAccount), and a sign-up or reset link that arrived meanwhile, opened after it. */
    private var creatingAccount = false
    private var linkAfterCreating: URL?

    func signupDone() {
        signingUp = false
        signupLink = nil
    }

    /*
     * The account, then a sign-in with its password as the web does. The words wait from before any session exists, so
     * a sign-in that fails here, or an app stopped before the check, still shows them first next time. Returns false
     * when the account exists but the sign-in didn't happen.
     */
    func createAccount(_ enrollment: SignupEnrollment, name: String, password: String) async throws -> Bool {
        let asked = Foreground.shared.stay
        creatingAccount = true
        defer {
            creatingAccount = false
            if let url = linkAfterCreating { linkAfterCreating = nil; open(url) }
        }
        signInGeneration += 1
        signingIn += 1
        defer { signingIn -= 1 }
        await wiping?.value
        let previous = AccountStore.shared.owner()
        // Marks the words as waiting (WordsWaiting) before the account is sent, not after its answer.
        _ = try await Auth.register(enrollment, name: name, password: password)
        let user: SessionUser
        do {
            user = try await Auth.signIn(origin: origin, email: enrollment.email, password: password)
        } catch {
            return false
        }
        await anotherAccount(since: previous)
        signupDone()
        phraseMade = asked
        signedUpHere = true
        signedIn(user)
        return true
    }

    /* The words were checked (here or, as the server says, anywhere): the drive opens. */
    func wordsChecked() {
        WordsWaiting.clear()
        wordsWaiting = false
        signedUpHere = false
    }

    /*
     * Rotates the account key, and leaves the app signed in under it when the rotation's own sign-in
     * went through (`Auth.rotateKeysKit`, which answers a second step with the new phrase).
     */
    func rotateKeys(as asked: SharedKeychain.Session, password: String, twoStep: StepAnswer?) async throws -> Auth.RotatedKeys {
        guard let email = user?.email else { throw AuthError.message(ErrorWords.generic) }
        signInGeneration += 1
        let previous = AccountStore.shared.owner()
        let made = try await Auth.rotateKeysKit(as: asked, email: email, password: password, twoStep: twoStep)
        if let user = made.user {
            await anotherAccount(since: previous)
            signedIn(user)
        }
        return made
    }

    /* The reset, then the app signed in under the new password, as a sign-in leaves it. */
    func recover(_ enrollment: RecoveryEnrollment, password: String, phrase: [String]) async throws -> NewWords {
        // The reset's screen may come to hold the account's only phrase: no link replaces it (`open`).
        resetHolds = true
        let asked = Foreground.shared.stay
        signInGeneration += 1
        signingIn += 1
        defer { signingIn -= 1 }
        await wiping?.value
        let previous = AccountStore.shared.owner()
        // And the session this phone has is ended by the reset: its end is this phone's own doing from here, so no
        // "You've been signed out" takes the reset's screen, and the words on it, away (`ownChange`).
        ownChange.begin()
        let account: RecoveredAccount
        do {
            account = try await Auth.recover(enrollment, password: password, phrase: phrase)
        } catch {
            ownChange.ended()
            resetReleased()
            throw error
        }
        // The new words wait to be checked even if the app is stopped before they are (the drive shows them first).
        WordsWaiting.set(userId: account.userId)
        // Not signed in (the sign-in after the reset failed, twice): the words are shown from here all the same, and
        // held until they are saved (`recoveredSignedOut`).
        if let user = account.user {
            await anotherAccount(since: previous)
            signedIn(user)
        } else {
            ownChange.hold()
        }
        // Either way the words are on the reset's screen now, and a link still waits until they are saved (`recoveryDone`).
        return NewWords(account: account, asked: asked)
    }

    /* A reset's new words, and when the reset was asked for. */
    struct NewWords {
        let account: RecoveredAccount
        let asked: Foreground.Stay
    }

    /*
     * A reset's words that are the account's, when that account is no longer the one signed in here: its session ended
     * (`ended`), or another signed in through the Files app. The reset's screen covers everything and nothing on it could
     * be finished, so it goes. The words stay marked as waiting (WordsWaiting): the account's next sign-in shows them first.
     */
    func resetWordsWait(ended: SharedKeychain.Session?) {
        if let ended { sessionLost(ended: ended) }
        recoveryDone()
    }

    /*
     * The new words of a reset that left the app signed out were saved and checked: on to sign-in,
     * with the address filled and what to do said. The check is recorded at that sign-in, if it is
     * this account's on this server.
     */
    func recoveredSignedOut(_ account: RecoveredAccount) async {
        WordsWaiting.clear()
        wordsWaiting = false
        // A session this phone still shows is left before sign-in comes up, or the app would go back to the drive it
        // had. The recovered account's own was ended by the reset (what the phone holds is kept, as when a session
        // ends). Another account's is ended now, as signing in over it would have: properly, on the server too.
        if state == .signedIn {
            if let user, user.id.lowercased() == account.userId.lowercased() {
                sessionClosed()
                lastOwner = owner
                SharedKeychain.delete(SharedKeychain.sessionAccount)
                self.user = nil
                vault = nil
                owner = nil
                state = .signedOut
            } else {
                await signOut()
            }
        }
        ownChange.wordsChecked(CheckedWords(userId: account.userId, origin: origin, recoveryVersion: account.certain ? account.recoveryVersion : 0))
        ownChange.settled()
        lastEmail = account.email
        recoveryDone()
        // Only a reset that is known to have been made says the password changed.
        NoticeCenter.shared.show(account.certain ? StepWords.signInAfterReset : StepWords.signInAfterUncertainReset, important: true)
    }
}

/* Time from the system to finish something after the app left the screen, until `end` or until the system wants it back. */
@MainActor
final class BackgroundTime {
    private var task = UIBackgroundTaskIdentifier.invalid

    /* `over`: iOS takes the time back. */
    init(_ name: String, over: @escaping @MainActor () -> Void = {}) {
        // Given back in the handler itself: iOS ends an app that still holds it when the handler returns.
        task = UIApplication.shared.beginBackgroundTask(withName: name) { [weak self] in
            over()
            self?.end()
        }
    }
    /* iOS gave some, and hasn't taken it back. */
    var isHeld: Bool { task != .invalid }

    func end() {
        guard task != .invalid else { return }
        UIApplication.shared.endBackgroundTask(task)
        task = .invalid
    }
}
