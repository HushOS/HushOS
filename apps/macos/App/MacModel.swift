import AppKit
import FileProvider
import HushOSKit
import Observation
import ServiceManagement
import os

private let log = Logger(subsystem: "com.hushos.app", category: "finder")

/*
 * Who is signed in on this Mac, and the HushOS location in Finder that goes with them. Signing in, the
 * session's checks and what a sign-out deletes are the kit's, as on the iPhone; there is no drive on
 * screen here, so this is the rest of it. The Finder extension opens its own vault from the shared keychain.
 */
@Observable
@MainActor
final class MacModel {
    enum State: Equatable { case checking, signedOut, signedIn }
    /* What Finder has of HushOS. `off`: the person hasn't turned the location on. `waiting`: the session is in doubt, so nothing is opened. */
    enum Finder: Equatable { case adding, ready, off, waiting, failed }

    static let defaultOrigin = "https://hushos.com"
    /* How often Finder is told to ask what changed, while the app runs. */
    private static let interval: Duration = .seconds(30)
    /* How many of those until Finder tries again what there was no room for: five minutes. */
    private static let roomEvery = 10
    /* How many until the families are checked again, for one joined or left: sooner while the window is open. A location checks its own when it is told to look. */
    private static let familiesEvery = 10

    private(set) var state: State = .checking
    private(set) var user: SessionUser?
    private(set) var storage: StorageAllowance?
    /* Files on their way from Finder to HushOS, and those it can't take. */
    private(set) var saving = 0
    private(set) var refused: [DiskRefusals.Refusal] = []
    private var uploads: Progress?
    /* The account's families, each with its own location in Finder once it is checked here. */
    private(set) var families: [FamilyLocation] = []
    private var checkingFamilies = false
    /* Asked for while a check ran: the families are read once more after it. */
    private var familiesAgain = false
    let here = HereOnMac()
    private(set) var finder: Finder = .adding
    private(set) var pendingStep: PendingSignIn?
    /* Why the last step, or the last session, ended: sign-in says it once. */
    var notice = ""
    private(set) var origin: String = SharedKeychain.config?.origin ?? MacModel.defaultOrigin
    private(set) var lastEmail = LastEmail.load() ?? ""
    private var watching: Task<Void, Never>?
    private var enabling: Task<Void, Never>?
    private var started = false
    private var looks = 0
    private(set) var signingIn = false

    /* The server's host, for "Signing in to …" when it isn't HushOS's own. */
    var selfHostedName: String? { origin == Self.defaultOrigin ? nil : URL(string: origin)?.host() ?? origin }

    /* The server chosen at sign-in, kept from then on: quitting before signing in doesn't go back to hushos.com. */
    func choose(_ origin: String) {
        self.origin = origin
        try? SharedKeychain.write(SharedKeychain.configAccount, SharedKeychain.Config(origin: origin))
    }

    /*
     * A sign-out under way, from before the session goes until Finder has let go of the files: the app may quit in
     * between, and macOS may refuse. In this app's own defaults, since the sign-out empties everything it shares.
     */
    private static let leavingKey = "leaving"
    private var leaving: Bool {
        get { UserDefaults.standard.bool(forKey: Self.leavingKey) }
        set { UserDefaults.standard.set(newValue, forKey: Self.leavingKey) }
    }

    func start() async {
        guard !started else { return }
        started = true
        Task { await FolderPush.retryDeletions() }
        if leaving {
            await finishLeaving()
            return
        }
        while true {
            switch await SessionLaunch.decide(stored: { SharedKeychain.session }, check: { try await Auth.checkSession($0, within: $1) }) {
            case .signIn(let session):
                state = .signedOut
                guard let session else { return }
                if SessionVerdicts.of(session) == .ended { SharedKeychain.delete(SharedKeychain.sessionAccount) } else { awaitAnswer(session) }
                return
            case .wipe(let session):
                guard SharedKeychain.session == session else { continue }
                await forgetRemoved()
                return
            case let .open(session, user, device):
                switch await SessionLaunch.claim(session) {
                case .changed: continue
                case .refused:
                    state = .signedOut
                    return
                case .mine: break
                }
                if let user, let device { Task { try? await Auth.registerDevice(if: device, as: session, email: user.email) } }
                entered(user ?? SessionUser(id: session.userId, name: "", email: lastEmail, credentialVersion: 0, role: "member"))
                return
            }
        }
    }

    /* A session in doubt the server hasn't answered for (no network at launch): asked until it does, or someone signs in. */
    private func awaitAnswer(_ session: SharedKeychain.Session) {
        watching?.cancel()
        watching = Task { [weak self] in
            while let self, !Task.isCancelled, state == .signedOut, SharedKeychain.session == session {
                try? await Task.sleep(for: .seconds(10), clock: .continuous)
                let answer = Task.isCancelled ? nil : try? await Auth.checkSession(session)
                guard !Task.isCancelled, state == .signedOut, pendingStep == nil, !signingIn, SharedKeychain.session == session else { continue }
                // What Finder's extension heard meanwhile is final, whether or not this was answered.
                if await over(session, answer) { return }
                // In use again, and not only answered for: Finder may have been refused once more since it was asked.
                guard case .signedIn(let user, _) = answer, await SessionLaunch.claim(session) == .mine else { continue }
                // Someone may be signing in since.
                if !Task.isCancelled, state == .signedOut, pendingStep == nil, !signingIn, SharedKeychain.sessionInUse == session { return entered(user) }
            }
        }
    }

    /* One at a time, whichever window asks: two would write each other's session and keys. */
    func signIn(email: String, password: String) async throws {
        guard !signingIn else { return }
        signingIn = true
        defer { signingIn = false }
        // The last account's files first, if macOS held on to them; the sign-in goes on once they are gone.
        if leaving {
            await finishLeaving(behind: true)
            guard !leaving else { return }
        }
        notice = ""
        switch try await Auth.startSignIn(origin: origin, email: email, password: password, by: .person, asksDevice: false) {
        case .signedIn(let user): entered(user, byHand: true)
        case .step(let pending): askStep(pending)
        }
    }

    /* The second step waits on screen, with what the password opened in memory only, until it is over. */
    private func askStep(_ pending: PendingSignIn) {
        if lastEmail.isEmpty { remember(pending.email) }
        pendingStep = pending
        let token = pending.challenge.token
        Task { [weak self] in
            try? await Task.sleep(for: max(.zero, pending.dropIn()), clock: .continuous)
            self?.cancelStep(StepWords.over, token: token)
        }
    }

    func answerStep(_ answer: StepAnswer) async throws {
        guard !signingIn else { return }
        signingIn = true
        defer { signingIn = false }
        guard let pending = pendingStep, pending.dropIn() > .zero else { throw StepError.refused(.expired, StepWords.over) }
        entered(try await Auth.answerStep(pending, proof: answer.proof, by: .person), byHand: true)
    }

    /* Back to the password. `token` names the step a late answer was for: it ends no other. */
    func cancelStep(_ reason: String = "", token: String? = nil) {
        guard let pending = pendingStep, token == nil || pending.challenge.token == token else { return }
        notice = reason
        pendingStep = nil
    }

    private func entered(_ user: SessionUser, byHand: Bool = false) {
        pendingStep = nil
        notice = ""
        self.user = user
        // The server that let them in, whatever was chosen meanwhile.
        if let session = SharedKeychain.session { origin = session.origin }
        if !user.email.isEmpty { remember(user.email) }
        TemporaryCopies.claim(AccountOwner.signedIn)
        state = .signedIn
        if byHand { here.pressed() }
        finder = .adding
        Task { await addToFinder() }
        watch()
        FolderPush.shared.start()
    }

    private func remember(_ email: String) {
        lastEmail = email
        LastEmail.save(email)
    }

    /* MARK: Finder */

    private func addToFinder() async {
        guard let owner = AccountOwner.signedIn else { return }
        await FilesDomain.register(for: owner)
        showLeftBehind()
        await readFinder()
        await readFamilies()
    }

    private func readFinder() async {
        guard let domains = try? await NSFileProviderManager.domains(), let ours = domains.first(where: { $0.identifier == FilesDomain.identifier }) else {
            finder = .failed
            return
        }
        // One location name serves every account: one that stayed another's (its removal failed) is never opened as this one's.
        guard let session = SharedKeychain.sessionInUse else {
            finder = .waiting
            return
        }
        guard FilesDomainOwner.shared.read() == AccountOwner(session) else {
            finder = .failed
            return
        }
        finder = ours.userEnabled ? .ready : .off
        if finder == .off { awaitEnable() }
    }

    func openInFinder() async {
        await readFinder()
        guard finder == .ready || finder == .off else { return }
        if !(await open(NSFileProviderDomain(identifier: FilesDomain.identifier, displayName: FilesDomain.name), for: { FilesDomainOwner.shared.read() == $0 })) { await readFinder() }
    }

    /* Whether the location was one to open. `its`: whether it is that account's, asked before and after the wait for its folder. */
    private func open(_ domain: NSFileProviderDomain, for its: (AccountOwner) -> Bool) async -> Bool {
        guard let manager = NSFileProviderManager(for: domain), let session = SharedKeychain.sessionInUse, its(AccountOwner(session)) else { return false }
        do {
            let url = try await manager.getUserVisibleURL(for: .rootContainer)
            // Still that session, and still its location.
            guard SharedKeychain.sessionInUse == session, its(AccountOwner(session)) else { return false }
            // The folder is the system's, not the app's: the sandbox lets it be opened only while it is held.
            let held = url.startAccessingSecurityScopedResource()
            defer { if held { url.stopAccessingSecurityScopedResource() } }
            let opened = NSWorkspace.shared.open(url)
            log.notice("open in Finder: held \(held), opened \(opened)")
            if !opened { NSWorkspace.shared.activateFileViewerSelecting([url]) }
            return true
        } catch {
            log.error("open in Finder: \(String(describing: type(of: error)), privacy: .public) \((error as NSError).code)")
            return false
        }
    }

    /* Only the person can turn the location on, in Finder, and nothing says when they did: asked often while it is off. */
    private func awaitEnable() {
        guard enabling == nil else { return }
        enabling = Task { [weak self] in
            while let self, !Task.isCancelled, state == .signedIn, finder == .off {
                try? await Task.sleep(for: .seconds(2))
                await readFinder()
            }
            self?.enabling = nil
            if self?.finder == .ready { FilesDomain.signal() }
        }
    }

    func retryFinder() async {
        finder = .adding
        await addToFinder()
    }

    func openWeb(_ path: String) {
        if let url = URL(string: origin + path) { NSWorkspace.shared.open(url) }
    }

    /*
     * While signed in: is the session still good, and Finder told to look. The server's own answer alone
     * signs anyone out; no answer at all changes nothing, and Finder says itself that it can't connect.
     */
    private func watch() {
        watching?.cancel()
        watching = Task { [weak self] in
            while !Task.isCancelled {
                await self?.look()
                try? await Task.sleep(for: Self.interval, clock: .continuous)
            }
        }
    }

    private func look() async {
        guard state == .signedIn, let session = SharedKeychain.session else { return }
        let doubted = SessionVerdicts.of(session) != .good
        // What Finder already heard is final, network or not; and after the wait, over what came back to this.
        if await over(session, nil) { return }
        guard let answer = try? await Auth.checkSession(session), SharedKeychain.session == session, state == .signedIn else { return }
        if await over(session, answer) { return }
        guard case .signedIn(let user, let device) = answer else { return }
        self.user = user
        if !user.email.isEmpty { remember(user.email) }
        if let device { try? await Auth.registerDevice(if: device, as: session, email: user.email) }
        if finder != .adding { await readFinder() }
        // A family left meanwhile took its location, whoever of us found it.
        showLeftBehind()
        // Finder pauses the location when it is refused, and goes on only when told that is over.
        if doubted {
            await FilesDomain.signedIn()
            FamilyFilesDomains.shared.reconcile(owner: AccountOwner(session))
        } else {
            FilesDomain.signal()
        }
        // So are saves that met no answer, whether or not this app met none itself, and those that met no room.
        await FilesDomain.resume(after: [.serverUnreachable])
        if looks % Self.roomEvery == 0 { await FilesDomain.resume(after: [.insufficientQuota]) }
        for family in families where family.state == .ready && looks % 2 == 0 { FamilyFilesDomains.shared.signal(family.id) }
        if looks % Self.familiesEvery == 0 { await readFamilies() }
        looks += 1
    }

    /* Every family checked, and its location added, kept or let go of by what the check finds. */
    func readFamilies() async {
        guard !checkingFamilies, state == .signedIn, let session = SharedKeychain.sessionInUse, FilesDomainOwner.shared.read() == AccountOwner(session),
              let sync = FamilySync.shared(for: Vault.shared(for: session)) else { return }
        checkingFamilies = true
        // The server is asked whether the session is over, as for any other refusal here.
        here.follow(sync, lost: { [weak self] in Task { await self?.look() } }, readAgain: { [weak self] in Task { await self?.readFamiliesAgain() } })
        defer {
            checkingFamilies = false
            if familiesAgain { Task { await readFamiliesAgain() } }
        }
        do {
            let found = try await sync.locate()
            // A location the system wouldn't take away when its family was left is asked for again.
            FamilyFilesDomains.shared.reconcile(owner: AccountOwner(session))
            guard state == .signedIn, SharedKeychain.sessionInUse == session else { return }
            // No answer says nothing new of a family: what was shown of it stays.
            let before = Dictionary(families.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
            let now = found.map { $0.state == .unanswered ? before[$0.id] ?? $0 : $0 }
            if now != families { families = now }
        } catch {
            log.error("families: \(String(describing: type(of: error)), privacy: .public)")
        }
    }

    /* After a take-over was stopped: a check under way ends first, then the families are read anew. */
    private func readFamiliesAgain() async {
        familiesAgain = checkingFamilies
        if !checkingFamilies { await readFamilies() }
    }

    /* One let go of meanwhile isn't opened, though the system may not have taken its location away yet. */
    func openFamily(_ family: FamilyLocation) async {
        let domain = NSFileProviderDomain(identifier: .init(FamilyFileIds.domain(family.id)), displayName: family.name)
        let opened = await open(domain) { FamilyFilesDomains.shared.admits(family.id, owner: $0) }
        if !opened { await readFamilies() }
    }

    /* The window's own question, asked while it shows: nothing else has a use for the answer. */
    func readStorage() async {
        guard state == .signedIn, let fresh = try? await Auth.storage(), state == .signedIn else { return }
        storage = fresh
    }

    /* Names of files, so only of the account signed in, whose location Finder has: asked before and after the wait. */
    func readWaiting() async {
        guard state == .signedIn, let session = SharedKeychain.sessionInUse, FilesDomainOwner.shared.read() == AccountOwner(session) else {
            refused = []
            saving = 0
            return
        }
        let found = await FilesDomain.refused(DiskRefusals(of: session))
        guard state == .signedIn, SharedKeychain.sessionInUse == session, FilesDomainOwner.shared.read() == AccountOwner(session) else { return }
        if uploads == nil { uploads = FilesDomain.uploads() }
        let left = uploads.map { $0.isFinished ? 0 : max(0, ($0.fileTotalCount ?? 0) - ($0.fileCompletedCount ?? 0)) } ?? 0
        guard found != refused || left != saving else { return }
        refused = found
        saving = left
        // What was just saved or refused changes what is left.
        await readStorage()
    }

    /* Open when the person signs in to this Mac, in the menu bar alone: what waits to be saved shows there, and changes made elsewhere reach Finder even from a server without a push relay. */
    var opensAtLogin: Bool { loginItem == .enabled }
    private var loginItem = SMAppService.mainApp.status

    func openAtLogin(_ on: Bool) {
        do {
            if on { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
        } catch {
            log.error("open at login: \((error as NSError).code)")
        }
        loginItem = SMAppService.mainApp.status
        // Turned off in System Settings once: only there can it be turned on again.
        if on, loginItem == .requiresApproval { SMAppService.openSystemSettingsLoginItems() }
    }

    func readLoginItem() { loginItem = SMAppService.mainApp.status }

    /*
     * Acts on a session that is over, as any process of ours has on record or as the server just said (`answer`, which a
     * full disk may not have let anyone write down); whether it was. A removal counts over an end: it takes the files too.
     */
    private func over(_ session: SharedKeychain.Session, _ answer: Auth.SessionCheck?) async -> Bool {
        guard SharedKeychain.session == session else { return false }
        let verdict = SessionVerdicts.of(session)
        if verdict == .removed || answer == .removed {
            await forgetRemoved()
            return true
        }
        guard verdict == .ended || answer == .ended else { return false }
        SharedKeychain.delete(SharedKeychain.sessionAccount)
        // Its vault and its families' keys leave memory, and a check still on its way writes nothing. What is on disk stays, for signing in again.
        SessionChange.closeLastSession()
        closed()
        notice = "You’ve been signed out. Sign in again to see your files in Finder."
        FilesDomain.signal()
        return true
    }

    /* MARK: Leaving */

    /*
     * Everything of the account on this Mac goes: the session and the keys, then Finder's location with what it downloaded,
     * and the lists. None of it waits for the server, which is told behind it, once, by the session from memory alone, as on
     * iPhone (AccountWipe.signOut).
     */
    func signOut() async {
        let session = SharedKeychain.session
        closed()
        state = .checking
        leaving = true
        SharedKeychain.deleteAccount()
        if let session { Task { await Auth.endSession(origin: session.origin, token: session.token) } }
        await finishLeaving()
    }

    /*
     * Finder's location first, then everything else of the account. Not over until the location is really gone: until
     * then every launch, and every try to sign in, does this again, and sign-in says so.
     */
    private func finishLeaving(behind: Bool = false) async {
        // Behind sign-in, whose fields stay as they were typed.
        if !behind { state = .checking }
        // The session before the location: the extension drops what it half downloaded only once nobody is signed in.
        let gone = SharedKeychain.deleteAccount()
        await FilesDomain.remove()
        showLeftBehind()
        AccountStore.shared.wipe()
        FamilySync.forget()
        remember("")
        if let domains = try? await NSFileProviderManager.domains(), !domains.contains(where: { $0.identifier == FilesDomain.identifier || FamilyFileIds.group(ofDomain: $0.identifier.rawValue) != nil }) {
            // The keychain may have refused: the session would open again.
            leaving = !gone
            if !gone { notice = SessionBusy.words }
        } else {
            log.error("leaving: Finder still has the location")
            notice = "You’re signed out, but macOS hasn’t removed HushOS from Finder yet, and files it downloaded may still be on this Mac. Sign in again to retry, or restart your Mac."
        }
        state = .signedOut
    }

    /* The server says this Mac was removed from the account: the same as a sign-out, and said so. */
    private func forgetRemoved() async {
        closed()
        leaving = true
        notice = ""
        await finishLeaving()
        if notice.isEmpty { notice = "This Mac was removed from your account. Sign in again to use it." }
    }

    /* Files that were in Finder's folder and never in HushOS: the system moved them out, and they are shown rather than lost. */
    private func showLeftBehind() {
        let kept = LeftBehind.shared.take()
        if !kept.isEmpty { NSWorkspace.shared.activateFileViewerSelecting(kept) }
    }

    private func closed() {
        here.ended()
        watching?.cancel()
        watching = nil
        enabling?.cancel()
        user = nil
        storage = nil
        refused = []
        saving = 0
        uploads = nil
        families = []
        pendingStep = nil
        state = .signedOut
    }
}
