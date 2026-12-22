import Foundation

/*
 * Who makes a sign-in. One the app makes by itself, after a password change or a key rotation, belongs to the session that
 * change was asked under, from its first request to its last write: once the person signed out, or another session is stored,
 * it sends and stores nothing more (`SignedOutMeanwhile`). No sign-in has a default, so none can forget to say.
 */
public enum SignInBy: Sendable {
    /* The person typed the password, or answered the step. */
    case person
    /* The app, after a change asked under this session. */
    case change(SharedKeychain.Session)

    /* Tests: a phone in place of this one. */
    @TaskLocal static var here: @Sendable (SharedKeychain.Session) -> Bool = { AccountWipe.stillHere($0) }

    /* Whether it may still go on. Read what it would send first, then ask: what was read is then this session's. */
    var stands: Bool {
        switch self {
        case .person: true
        case .change(let session): Self.here(session)
        }
    }

    func require() throws { if !stands { throw SignedOutMeanwhile() } }
}
