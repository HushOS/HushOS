import Foundation
import HushOSCore
import os

/*
 * The password someone typed for an account that exists, proved with OPAQUE: every place that takes it goes
 * through here (sign-in, Change password, Rotate account key, Delete account, Devices, two-step).
 *
 * Until December 2026 the web's boxes held 128 characters, so a longer password pasted there was cut without a
 * word and its start became the account's; the phones took the whole. Whoever types it now can't know which, so
 * it is sent as typed, and once more as the web's box would have held it (`passwordAsBoxHeld`).
 *
 * Only when the password itself is wrong, which the core finds before the server is asked to finish. Whatever
 * `ask` throws (a limit, no connection, an ended session) says nothing about the password and isn't tried again.
 */
enum TypedPassword {
    struct Opened<Challenge> {
        /* The one that opened the account. Everything after it in the same step uses this, never what was typed. */
        let password: String
        /* What the server answered that try with: its attempt, and whatever came with it. */
        let challenge: Challenge
        let finish: LoginFinish
    }

    /*
     * The session whose password turned out to be a longer one cut: its next confirmation starts with that form,
     * as each start never finished counts with the server as a guess, and an owner who confirms often would be
     * warned about themselves. In memory only, and only that it is so. It ends with the session: signing out,
     * another account and a password change each bring another.
     */
    private static let heldOpens = OSAllocatedUnfairLock<String?>(initialState: nil)

    /* Tests put their own here: the real one needs a real server's reply. */
    @TaskLocal static var finishLogin: @Sendable (String, Data, String) throws -> LoginFinish? = {
        try opaqueFinishLogin(password: $0, state: $1, loginResponse: $2)
    }

    /*
     * `ask` sends the start of one try and returns the server's `loginResponse` with the rest of its answer; it is
     * handed the password being tried. `session`: the one a confirmation is made in; nil at a sign-in. Nil when the password is wrong both ways.
     */
    static func open<Challenge>(
        _ typed: String, in session: SharedKeychain.Session?, isolation: isolated (any Actor)? = #isolation,
        ask: (_ password: String, _ startRequest: String) async throws -> (loginResponse: String, challenge: Challenge)
    ) async throws -> Opened<Challenge>? {
        func attempt(_ password: String) async throws -> Opened<Challenge>? {
            let start = try opaqueStartLogin(password: password)
            let (loginResponse, challenge) = try await ask(password, start.request)
            guard let finish = try finishLogin(password, start.state, loginResponse) else { return nil }
            return Opened(password: password, challenge: challenge, finish: finish)
        }
        guard let held = passwordAsBoxHeld(typed: typed) else { return try await attempt(typed) }
        let heldFirst = session != nil && heldOpens.withLock { $0 } == session?.token
        for password in heldFirst ? [held, typed] : [typed, held] {
            guard let opened = try await attempt(password) else { continue }
            if password == held, let session { heldOpens.withLock { $0 = session.token } }
            return opened
        }
        return nil
    }

    /*
     * The proof a change carries, from a route that only answers the exchange (`…/reauth`, `delete/start`), and the
     * session to send that change in: the one stored when it was asked for. Both tries are made in it, and nothing is
     * handed over once another account has signed in through the Files app.
     */
    static func proof(_ typed: String, from path: String, wrong: String) async throws -> (body: [String: Any], session: SharedKeychain.Session) {
        let asked = try Auth.session()
        let body = try await proof(typed, from: path, as: asked, wrong: wrong)
        try SignInBy.change(asked).require()
        return (body, asked)
    }

    /* The same for a session the caller names, whoever is signed in by now. */
    static func proof(_ typed: String, from path: String, as owner: SharedKeychain.Session, wrong: String) async throws -> [String: Any] {
        try await proven(typed, from: path, as: owner, wrong: wrong).body
    }

    /* With what the password opened, for a change whose answer brings the account key it wraps. */
    static func proven(_ typed: String, from path: String, as owner: SharedKeychain.Session, wrong: String) async throws -> (body: [String: Any], exportKey: Data) {
        let opened = try await open(typed, in: owner) { _, request in
            let started = try await Auth.call(path, method: "POST", body: ["startLoginRequest": request], as: owner)
            guard let attemptToken = started["attemptToken"] as? String, let loginResponse = started["loginResponse"] as? String else {
                throw AuthError.message("Unexpected reply from HushOS.")
            }
            return (loginResponse, attemptToken)
        }
        guard let opened else { throw AuthError.message(wrong) }
        return (["attemptToken": opened.challenge, "finishLoginRequest": opened.finish.request], opened.finish.exportKey)
    }
}
