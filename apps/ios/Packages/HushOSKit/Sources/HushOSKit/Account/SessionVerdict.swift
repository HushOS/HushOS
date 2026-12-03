import Foundation

/*
 * What the server has said of one session, kept in the app group for the app and its extensions alike, by the session's tag
 * (never its token). `good` lets a launch show what is on the phone before it asks (AppModel.start). Any refusal, heard by
 * any of them, is the end of that session: it outranks `good`, nothing takes it back, and an extension, or a launch without a
 * network, goes by it.
 */
public enum SessionVerdict: String, CaseIterable, Sendable {
    case good
    /* A 401: over, and whether this phone was removed from the account isn't known. */
    case refused
    /* The session route's own answers: over, and this phone wasn't removed; or it was, and what it keeps goes. */
    case ended, removed
}

public enum SessionVerdicts {
    /* A test's own folder in place of the app group's. */
    @TaskLocal static var home: URL?

    /* Among the account's files (AccountStore.accountFiles): it goes with a sign-out. */
    static let path = "local/sessions"
    private static var folder: URL { home ?? Unbacked.group.appendingPathComponent(path, isDirectory: true) }

    /* One empty file for each thing said, never one rewritten: two processes' answers can't undo each other. */
    private static func file(_ verdict: SessionVerdict, _ tag: String) -> URL { folder.appendingPathComponent("\(tag).\(verdict.rawValue)") }

    public static func record(_ verdict: SessionVerdict, _ session: SharedKeychain.Session) { record(verdict, tag: session.tag) }

    static func record(_ verdict: SessionVerdict, tag: String) {
        Unbacked.folder(folder)
        try? Data().write(to: file(verdict, tag))
    }

    /* The last word on it: the gravest thing said. */
    public static func of(_ session: SharedKeychain.Session) -> SessionVerdict? {
        SessionVerdict.allCases.last { FileManager.default.fileExists(atPath: file($0, session.tag).path) }
    }

    public static func isOver(_ session: SharedKeychain.Session) -> Bool { of(session).map { $0 != .good } ?? false }

    /* A reply to a request sent under `session`. Only the server's own 401 ends it, its refusal in words: a page or an empty body came from something in the way. */
    static func heard(_ status: Int, _ body: Data, _ session: SharedKeychain.Session) {
        guard status == 401, (try? JSONSerialization.jsonObject(with: body) as? [String: Any])?["message"] is String else { return }
        record(.refused, session)
    }
}

extension SharedKeychain {
    /* The stored session while nothing said it is over: what opens the drive, in the app and in its extensions. */
    public static var sessionInUse: Session? { session.flatMap(inUse) }
    static func inUse(_ session: Session) -> Session? { SessionVerdicts.isOver(session) ? nil : session }
}

/*
 * The app's question to the server whether a session still stands, asked behind a drive already open, or at sign-in about one
 * that was refused (was this phone removed?). It stays open until the server answers: again when the network is back, and when
 * the app comes to the front. The first answer is the one that counts, and is acted on at once, unless someone signed in
 * since. A session that ended under an open editor closes the drive as the editor leaves (its draft kept, as ever).
 */
@MainActor public final class SessionWatch {
    @MainActor public struct Acts {
        let check: @MainActor (SharedKeychain.Session) async throws -> Auth.SessionCheck
        let stored: () -> SharedKeychain.Session?
        /* Counts sign-ins begun: an answer asked for before one is about nobody. */
        let signIns: () -> Int
        let editorOpen: () -> Bool
        let stands: (SharedKeychain.Session, SessionUser, SessionDevice?) -> Void
        let ended: (SharedKeychain.Session) -> Void
        let removed: @MainActor (SharedKeychain.Session) async -> Void

        public init(check: @escaping @MainActor (SharedKeychain.Session) async throws -> Auth.SessionCheck, stored: @escaping () -> SharedKeychain.Session?,
                    signIns: @escaping () -> Int, editorOpen: @escaping () -> Bool, stands: @escaping (SharedKeychain.Session, SessionUser, SessionDevice?) -> Void,
                    ended: @escaping (SharedKeychain.Session) -> Void, removed: @escaping @MainActor (SharedKeychain.Session) async -> Void) {
            (self.check, self.stored, self.signIns, self.editorOpen) = (check, stored, signIns, editorOpen)
            (self.stands, self.ended, self.removed) = (stands, ended, removed)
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
        repeat {
            askAgain = false
            guard let session = open else { return }
            let signIns = acts.signIns()
            guard let answer = try? await acts.check(session) else { continue }
            guard open == session else { continue }
            open = nil
            guard signIns == acts.signIns(), acts.stored().map({ $0 == session }) ?? true else { continue }
            switch answer {
            case let .signedIn(user, device): acts.stands(session, user, device)
            case .ended: end(session)
            case .removed: await acts.removed(session)
            }
        } while askAgain
    }

    /* Known to be over: closed now, or as the editor over it leaves. */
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
