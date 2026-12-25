import Foundation

/*
 * A wipe owed: whose account leaves the phone, and the session it leaves with (by its tag). Written before anything of the
 * account goes and cleared only once everything went, so a wipe cut short, or put off for want of the lock, is finished at the
 * next launch or return to the front, and by the Files extension, even when no session is left to start it from. Kept files the
 * disk won't let go of have a mark of their own (`KeptOwed`), which holds up no sign-in.
 */
public struct OwedWipe: Codable, Sendable, Equatable {
    public let owner: AccountOwner
    let session: String

    public init(_ session: SharedKeychain.Session) {
        owner = AccountOwner(session)
        self.session = session.tag
    }

    /* Keys without a session, of an account nobody can name any more (`NewInstallation`): any session stored is somebody else's. */
    static let nobodys = OwedWipe(owner: AccountOwner(userId: "", origin: ""), session: "")
    private init(owner: AccountOwner, session: String) { (self.owner, self.session) = (owner, session) }
}

/*
 * Everything of an account going from this phone, on a sign-out, a deletion and a removal, while the Files sheet may be signing
 * someone in from its own process. `SessionLock` orders the two.
 */
public enum AccountWipe {
    public enum Outcome: Equatable, Sendable {
        /* The session and the account's data went. The wipe stays owed while a Files location, or the mirror, is still to go. */
        case wiped
        /* Another session was stored first: nothing of it was touched, and nothing is owed any more (its sign-in claimed the phone). */
        case replaced
        /* The lock wasn't had, its time ran out, or the keychain didn't answer: the wipe stays owed. */
        case deferred
    }

    /* Nil while the stored session is still the one leaving, or none is and the data is nobody else's. */
    static func look(_ owed: OwedWipe, stored: SharedKeychain.Lookup<SharedKeychain.Session>, owner: AccountOwner?) -> Outcome? {
        guard case .read(let session) = stored else { return .deferred }
        if let session { return session.tag == owed.session ? nil : .replaced }
        return owner == nil || owner == owed.owner ? nil : .replaced
    }

    /*
     * Whether what this phone holds is still `session`'s account's: that session is the stored one, or it ended and nobody
     * signed in since. Not once it was wiped, nor while a wipe is owed.
     */
    static func stillHere(_ session: SharedKeychain.Session, store: AccountStore = .shared,
                          stored: SharedKeychain.Lookup<SharedKeychain.Session> = SharedKeychain.sessionLookup) -> Bool {
        guard case .read(let now) = stored, store.owed() == nil else { return false }
        if let now { return now.tag == session.tag }
        return store.owner() == AccountOwner(session)
    }

    /*
     * A key that a server's answer brought for `session`'s account, stored by `write` in one step with the look, so never after
     * the account's wipe: whether it was. Nil when that can't be told, without the lock or with a keychain that doesn't answer,
     * and nothing is stored: the next unlock makes that key again, and one that can't be made twice is `keep`'s.
     */
    @discardableResult
    static func ifHere(_ session: SharedKeychain.Session, store: AccountStore = .shared,
                       stored: @Sendable () -> SharedKeychain.Lookup<SharedKeychain.Session> = { SharedKeychain.sessionLookup },
                       patience: Duration = .seconds(5), write: () throws -> Void) async throws -> Bool? {
        try await SessionLock.hold(patience: patience) { _ -> Bool? in
            let found = stored()
            if stillHere(session, store: store, stored: found) {
                try write()
                return true
            }
            if case .failed = found, store.owed() == nil { return nil }
            return false
        } ?? nil
    }

    /*
     * A key the server knows already and that is only here, stored as `ifHere` does. When the lock isn't had, or the keychain
     * doesn't answer or refuses, tried again in this process for as long as the account is still here (the task returned): lost, this phone's
     * device would have a key at the server that nobody holds.
     */
    @discardableResult
    static func keep(_ session: SharedKeychain.Session, store: AccountStore = .shared,
                     stored: @escaping @Sendable () -> SharedKeychain.Lookup<SharedKeychain.Session> = { SharedKeychain.sessionLookup },
                     patience: Duration = .seconds(5), pause: @escaping @Sendable (_ tries: Int) -> Duration = { .seconds(min(1 << $0, 60)) },
                     write: @escaping @Sendable () throws -> Void) async -> Task<Void, Never>? {
        @Sendable func settled() async -> Bool { (try? await ifHere(session, store: store, stored: stored, patience: patience, write: write)) != nil }
        if await settled() { return nil }
        return Task {
            for tries in 0... {
                try? await Task.sleep(for: pause(min(tries, 6)))
                if Task.isCancelled { return }
                if await settled() { return }
            }
        }
    }

    /* A wipe's last step: the session and the keys (`keys`, whether they are gone), then the data, whatever became of the keys. Whether it all went. */
    public static func clear(_ store: AccountStore = .shared, keys: () -> Bool = { SharedKeychain.deleteAccount() }) -> Bool {
        let gone = keys()
        return store.wipe() && gone
    }

    /*
     * Under the lock: a look, the Files locations (`locations` says whether they all went, and asks the look it is handed
     * before each step of its own), then the look again and, in the same synchronous step, `wipe`: the session and the data,
     * and whether all of it went.
     */
    @MainActor public static func run(
        _ owed: OwedWipe, store: AccountStore = .shared,
        stored: @escaping @Sendable () -> SharedKeychain.Lookup<SharedKeychain.Session> = { SharedKeychain.sessionLookup },
        patience: Duration = .seconds(5),
        locations: @escaping @Sendable (_ still: @escaping @Sendable () -> Bool) async -> Bool,
        wipe: () -> Bool
    ) async -> Outcome {
        let outcome = await SessionLock.hold(patience: patience) { hold -> Outcome in
            let look: @Sendable () -> Outcome? = {
                let found = Self.look(owed, stored: stored(), owner: store.owner())
                // Asked last: the time may have run out while the keychain answered.
                return hold.stands ? found : .deferred
            }
            var found = look()
            var gone = false
            if found == nil {
                gone = await hold.whileStanding { await locations { look() == nil } } ?? false
                found = look()
            }
            if let found {
                if found == .replaced { store.settle() }
                return found
            }
            if wipe(), gone { store.settle() }
            return .wiped
        }
        return outcome ?? .deferred
    }

    /*
     * A sign-out: the phone first, then the server told that the session is over, behind it and once, so a server that hangs
     * keeps nothing of the account on the phone. `tell` has the session from memory alone; nothing keeps it to ask again. A
     * server it never reaches lists the device as signed in until the session runs out (30 days after its last request), and
     * in the account's devices until it is removed there; nothing that could use that session is left on this phone.
     */
    @MainActor public static func signOut(
        _ leaving: SharedKeychain.Session, wipe: () async -> Outcome, tell: @escaping @Sendable (SharedKeychain.Session) async -> Void
    ) async -> Outcome {
        let outcome = await wipe()
        Task { await tell(leaving) }
        return outcome
    }

    /*
     * The Files extension's part of a wipe still owed, when it is asked for anything while nobody is signed in: the session
     * and the data, at once and only if the lock is free. The locations, the app's queue and its notices are the app's to
     * end, so the wipe stays owed.
     */
    public static func finishOwed(
        store: AccountStore = .shared, stored: @Sendable () -> SharedKeychain.Lookup<SharedKeychain.Session> = { SharedKeychain.sessionLookup },
        deleteSession: @Sendable () -> Void = { SharedKeychain.deleteAccount() }
    ) async {
        guard store.owed() != nil else { return }
        _ = await SessionLock.hold(patience: .zero) { _ in
            let session = stored()
            let owner = store.owner()
            guard let owed = store.owed(), look(owed, stored: session, owner: owner) == nil else { return }
            // Done already, but for the app's part.
            if case .read(nil) = session, owner == nil { return }
            deleteSession()
            store.wipe()
        }
    }
}
