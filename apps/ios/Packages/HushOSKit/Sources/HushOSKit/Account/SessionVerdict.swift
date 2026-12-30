import Foundation

/*
 * What is known of one session, kept in the app group for the app and its extensions alike, by the session's tag (never its
 * token). Only the server's session route (Auth.checkSession) says `good`, `ended` or `removed`, and the last two are the end
 * of it. A 401 to any other request only suspends it: the server may have ended it, or something in front of the server (an
 * access gateway) may have answered for it. Until the route is asked nothing opens and nothing is written under it, in any
 * process, and nothing of it is let go of either.
 */
public enum SessionVerdict: String, Sendable {
    case good, suspended, ended, removed
}

public enum SessionVerdicts {
    /* A test's own folder in place of the app group's. */
    @TaskLocal static var home: URL?

    /* Among the account's files (AccountStore.accountFiles): it goes with a sign-out. */
    static let path = "local/sessions"
    private static var folder: URL { home ?? Unbacked.group.appendingPathComponent(path, isDirectory: true) }

    /* One empty file for each thing heard, never one rewritten, so two processes' answers can't undo each other. Each 401 is a file of its own. False where it couldn't be written. */
    @discardableResult
    private static func note(_ name: String, _ session: SharedKeychain.Session) -> Bool {
        Unbacked.folder(folder)
        let isWritten = (try? Data().write(to: folder.appendingPathComponent("\(session.tag).\(name)"))) != nil
        if name != SessionVerdict.good.rawValue { SharedKeychain.moved() }
        return isWritten
    }

    private static func notes(_ session: SharedKeychain.Session) -> [String] {
        ((try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? []).filter { $0.hasPrefix(session.tag + ".") }.map { String($0.dropFirst(session.tag.count + 1)) }
    }

    /* There, and not to be read: whether a session is out can't be told. Without the folder nothing was heard. */
    static var isUnreadable: Bool { FileManager.default.fileExists(atPath: folder.path) && (try? FileManager.default.contentsOfDirectory(atPath: folder.path)) == nil }

    /* The session route's answer. */
    public static func record(_ verdict: SessionVerdict, _ session: SharedKeychain.Session) { note(verdict.rawValue, session) }

    /* Any other request's 401. One the disk didn't take stands in this process (`StandingNoes`), until it is lifted here as any other, or by a good answer. */
    public static func suspend(_ session: SharedKeychain.Session) {
        let name = "\(SessionVerdict.suspended.rawValue)-\(UUID().uuidString)"
        // Not looked for afterwards: another process may have lifted it by then.
        if !note(name, session) { StandingNoes.of(session).suspended(name, session) }
    }

    /* The 401s heard so far: what an answer asked for now can lift. One heard while it is on its way is newer than the answer. */
    static func suspensions(_ session: SharedKeychain.Session) -> [String] {
        notes(session).filter { $0.hasPrefix(SessionVerdict.suspended.rawValue) } + StandingNoes.of(session).suspensions
    }

    static func lift(_ heard: [String], _ session: SharedKeychain.Session) {
        for name in heard { try? FileManager.default.removeItem(at: folder.appendingPathComponent("\(session.tag).\(name)")) }
        StandingNoes.of(session).lift(heard)
    }

    public static func of(_ session: SharedKeychain.Session) -> SessionVerdict? {
        let notes = notes(session)
        for final in [SessionVerdict.removed, .ended] where notes.contains(final.rawValue) { return final }
        if notes.contains(where: { $0.hasPrefix(SessionVerdict.suspended.rawValue) }) { return .suspended }
        return notes.contains(SessionVerdict.good.rawValue) ? .good : nil
    }

    /* Over, or suspended: nothing opens and nothing is written under it. */
    public static func isOut(_ session: SharedKeychain.Session) -> Bool { of(session).map { $0 != .good } ?? false }

    static func heard(_ status: Int, _ session: SharedKeychain.Session) { if status == 401 { suspend(session) } }
}

extension SessionVerdicts {
    /*
     * The server at `origin` said who a session is (`user`): the session is good, and the address is kept for its account
     * (`LastEmail.placeholder`). Only for a session of that account, the server and the user id both: one Files stored for
     * another account while the answer was on its way (the same id on another server included) is never said good on it,
     * nor given its address. False when it wasn't.
     */
    @discardableResult
    public static func confirm(_ user: SessionUser, at origin: String, for session: SharedKeychain.Session?, emails: URL? = nil) -> Bool {
        guard let session, AccountOwner(session) == AccountOwner(userId: user.id, origin: origin) else { return false }
        record(.good, session)
        LastEmail.confirm(user.email, for: AccountOwner(session), in: emails)
        return true
    }
}

extension SharedKeychain {
    /*
     * The stored session while it is neither over nor suspended, nor one that signed out and whose wipe is still owed (the
     * keychain may have kept it), nor one a deleted HushOS may have left (`NewInstallation`), nor one that hasn't claimed the phone (`AccountStore.adopt`): what opens the drive, in the app
     * and in its extensions.
     */
    public static var sessionInUse: Session? { session.flatMap { inUse($0) } }
    static func inUse(_ session: Session, store: AccountStore = .shared) -> Session? {
        SessionVerdicts.isOut(session) || isLeaving(session, store: store) || !store.admits(AccountOwner(session)) ? nil : session
    }

    /* Still stored, but its wipe is owed, or it isn't settled yet that it isn't. */
    public static func isLeaving(_ session: Session, store: AccountStore = .shared) -> Bool { store.owed()?.session == session.tag || store.isNew }
}

/*
 * What a launch shows. Every wait may have seen another session stored (a sign-in from Files) or this one spoken of by another
 * process, so after each the session and its verdict are read again, and what stands then decides. A suspended session, and
 * one nothing is known of, are asked about first.
 */
public enum SessionLaunch: Equatable, Sendable {
    /* Nobody stored, or a session that is over, or that nothing answered for: whatever is on the phone stays. */
    case signIn(SharedKeychain.Session?)
    /* `user`: as the server just said; nil when it is still to be asked. */
    case open(SharedKeychain.Session, SessionUser?, SessionDevice?)
    case wipe(SharedKeychain.Session)

    /* How long a launch waits on a suspended session. One nothing is known of opens what is on the phone without an answer, after the usual wait. */
    public static let patience: TimeInterval = 4

    @MainActor public static func decide(stored: () -> SharedKeychain.Session?, verdict: (SharedKeychain.Session) -> SessionVerdict? = SessionVerdicts.of,
                                         check: @MainActor (SharedKeychain.Session, TimeInterval) async throws -> Auth.SessionCheck) async -> SessionLaunch {
        for _ in 0 ..< 5 {
            guard let session = stored() else { return .signIn(nil) }
            let before = verdict(session)
            switch before {
            case .removed: return .wipe(session)
            case .ended: return .signIn(session)
            case .good: return .open(session, nil, nil)
            case .suspended, nil: break
            }
            let answer = try? await check(session, before == .suspended ? patience : 20)
            guard stored() == session else { continue }
            switch (verdict(session), answer) {
            case (.good, .signedIn(let user, let device)?): return .open(session, user, device)
            // Nothing heard of it at all, the server not reached: as offline.
            case (nil, nil): return .open(session, nil, nil)
            case (.suspended, nil): return .signIn(session)
            default: continue
            }
        }
        return .signIn(stored())
    }

    public enum Claim: Equatable, Sendable {
        /* The phone is claimed for it (`AccountStore.adopt`): it may open. */
        case mine
        /* Another session is stored since, or this one is over or in doubt: `decide` again. */
        case changed
        /* It is still stored, and good, but whose data is here can't be told, or the last account's didn't go. Asking again at once says the same: signing in tries it anew. */
        case refused
    }

    /*
     * The session `decide` said to open. Where the phone isn't recorded as its account's yet, looking at what is stored and
     * claiming it are one step under `SessionLock`, as a sign-in's are (`Auth.land`): one in the Files sheet comes before the
     * look, which then finds its session, or after the claim. Without the lock nothing is claimed.
     */
    @MainActor public static func claim(_ session: SharedKeychain.Session, stored: () -> SharedKeychain.Session? = { SharedKeychain.session }, store: AccountStore = .shared) async -> Claim {
        await claim(session, stored: stored, store: store, patience: .seconds(15))
    }

    @MainActor static func claim(_ session: SharedKeychain.Session, stored: () -> SharedKeychain.Session?, store: AccountStore, patience: Duration) async -> Claim {
        func look() -> Claim? {
            guard stored() == session, !SessionVerdicts.isOut(session) else { return .changed }
            return SharedKeychain.isLeaving(session, store: store) ? .refused : nil
        }
        if let said = look() { return said }
        if store.owner() != AccountOwner(session) {
            let claimed = await SessionLock.hold(patience: patience) { _ -> Claim? in
                if let said = look() { return said }
                return (try? store.adopt(AccountOwner(session))) == nil ? .refused : nil
            }
            guard let claimed else { return .refused }
            if let said = claimed { return said }
        }
        guard stored() == session, !SessionVerdicts.isOut(session) else { return .changed }
        return SharedKeychain.inUse(session, store: store) == nil ? .refused : .mine
    }
}

/*
 * The app's question to the server whether a session still stands, asked behind a drive already open, or at sign-in about one
 * that is suspended. It stays open until the server answers: again when the network is back, and when the app comes to the
 * front. The first answer is the one that counts, and is acted on at once, unless someone signed in since or a 401 came
 * while it was on its way. An end or a removal another process recorded (Files or Finder asked too, and the server answered
 * them) counts over an older answer, and over none: it is read after every request, answered or not, and closes the drive
 * at once, the app's end of a session then doing what it does with a recorded removal. A session that is out under an open
 * editor closes the drive as the editor leaves (its draft kept, as ever).
 */
@MainActor public final class SessionWatch {
    @MainActor public struct Acts {
        let check: @MainActor (SharedKeychain.Session) async throws -> Auth.SessionCheck
        let stored: () -> SharedKeychain.Session?
        let verdict: (SharedKeychain.Session) -> SessionVerdict?
        /* Counts sign-ins begun: an answer asked for before one is about nobody. */
        let signIns: () -> Int
        let editorOpen: () -> Bool
        /* Behind the app lock: no drive closes for an end there, but a removal wipes. */
        let locked: () -> Bool
        let stands: (SharedKeychain.Session, SessionUser, SessionDevice?) -> Void
        let ended: (SharedKeychain.Session) -> Void
        let removed: @MainActor (SharedKeychain.Session) async -> Void
        /* Another session was stored while the question was out (a sign-in from Files): the app looks at that one, never with this answer. */
        let replaced: @MainActor (SharedKeychain.Session) -> Void

        public init(check: @escaping @MainActor (SharedKeychain.Session) async throws -> Auth.SessionCheck, stored: @escaping () -> SharedKeychain.Session?,
                    verdict: @escaping (SharedKeychain.Session) -> SessionVerdict? = SessionVerdicts.of, signIns: @escaping () -> Int, editorOpen: @escaping () -> Bool, locked: @escaping () -> Bool = { false }, stands: @escaping (SharedKeychain.Session, SessionUser, SessionDevice?) -> Void,
                    ended: @escaping (SharedKeychain.Session) -> Void, removed: @escaping @MainActor (SharedKeychain.Session) async -> Void,
                    replaced: @escaping @MainActor (SharedKeychain.Session) -> Void = { _ in }) {
            (self.check, self.stored, self.verdict, self.signIns, self.editorOpen) = (check, stored, verdict, signIns, editorOpen)
            (self.locked, self.stands, self.ended, self.removed, self.replaced) = (locked, stands, ended, removed, replaced)
        }
    }

    private let acts: Acts
    /* Asked about, and not answered yet. */
    private var open: SharedKeychain.Session?
    /* Over, its drive still under an open editor. */
    private var leaving: SharedKeychain.Session?
    private var running: Task<Void, Never>?
    private var askAgain = false

    public init(_ acts: Acts) { self.acts = acts }

    /* To be asked when there is a chance of an answer: the last one didn't come. */
    public func keep(_ session: SharedKeychain.Session) { open = session }

    public func ask(_ session: SharedKeychain.Session) async {
        open = session
        await again()
    }

    /* Back on the network, or on screen: whatever is still open, asked again. One request at a time. */
    public func again() async {
        if let running {
            askAgain = true
            return await running.value
        }
        guard open != nil else { return }
        let task = Task { await run() }
        running = task
        await task.value
    }

    private func run() async {
        defer { running = nil }
        var again = false
        repeat {
            askAgain = false
            guard let session = open else { return }
            let signIns = acts.signIns()
            let answer = try? await acts.check(session)
            guard open == session else { continue }
            let stored = acts.stored()
            guard signIns == acts.signIns(), stored.map({ $0 == session }) ?? true else {
                // Someone signed in meanwhile: this answer is about nobody. Without one the question stays, as ever.
                if answer != nil { open = nil }
                // Stored by another process (a sign-in from Files), under a drive that may still show this session's account:
                // the app is told, whatever the answer was, and looks at the stored one itself.
                if signIns == acts.signIns(), let stored, stored != session {
                    open = nil
                    acts.replaced(session)
                }
                continue
            }
            // An end or a removal another process recorded while this was out outranks an older answer, and stands without one:
            // the drive closes now (`end`; the app's end of a session wipes a recorded removal, as ever).
            let verdict = acts.verdict(session)
            switch (answer, verdict) {
            case (.removed?, _):
                open = nil
                await acts.removed(session)
            case (_, .removed?) where acts.locked():
                open = nil
                await acts.removed(session)
            case (.ended?, _), (_, .ended?), (_, .removed?):
                open = nil
                end(session)
            case (nil, _):
                continue
            case let (.signedIn(user, device)?, verdict):
                if verdict == .suspended {
                    // Refused again while the answer was on its way: asked once more now, then when there is reason to.
                    askAgain = askAgain || !again
                    again = true
                    continue
                }
                open = nil
                leaving = nil
                acts.stands(session, user, device)
            }
        } while askAgain
    }

    /* Known to be over, or suspended with no answer to be had: closed now, or as the editor over it leaves. */
    public func end(_ session: SharedKeychain.Session) {
        if acts.editorOpen() { leaving = session } else { acts.ended(session) }
    }

    /* The editor's screen has gone. */
    public func editorLeft() {
        guard let session = leaving else { return }
        leaving = nil
        if acts.stored().map({ $0 == session }) ?? true { acts.ended(session) }
    }
}
