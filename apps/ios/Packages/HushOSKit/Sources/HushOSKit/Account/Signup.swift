import Foundation
import HushOSCore

/* A verified sign-up, by code or by link: the address it confirmed, and the enrollment the server wants back. */
public struct SignupEnrollment: Sendable, Equatable {
    public let email: String
    let origin: String
    let token: String
}

/*
 * Sign-up, as the web's /register: the server emails a code and a link; either proves the address and
 * leaves an enrollment token (kept in memory only); the password registers with OPAQUE; every
 * key is made on this phone by the core (`accountCreate`) and only sealed halves and public keys
 * are sent. The caller then signs in with the password, as the web does, and reads the phrase back.
 */
extension Auth {
    /* Returns the code's handle, which the server wants back with the code; nil when the email has a link only (codes paused, or an older server). */
    static func requestSignupEmail(origin: String, email: String) async throws -> String? {
        // `app`: the link comes back as /register/complete?app=1, the only sign-up link this app claims (apple-app-site-association).
        try await recoveryRequest(origin, "/api/auth/register/email", body: ["email": email, "app": true, "code": true]).body["handle"] as? String
    }

    /* The emailed code, traded for the enrollment. A refusal the page acts on is thrown as `SignupCodeRefusal`. */
    static func verifySignupCode(origin: String, email: String, handle: String, code: String) async throws -> SignupEnrollment {
        let reply = try await enrollmentReply(origin, "/api/auth/register/code", body: ["email": email, "handle": handle, "code": code])
        if let refusal = SignupCodeRefusal(status: reply.status, body: reply.body), !(200 ..< 300).contains(reply.status) { throw refusal }
        return try signupEnrollment(try reply.answered(), origin: origin)
    }

    /* The emailed link's token, traded for the enrollment; a link meant for a reset says so. */
    static func verifySignupLink(origin: String, token: String) async throws -> SignupEnrollment {
        try signupEnrollment(try await recoveryRequest(origin, "/api/auth/register/verify", body: ["token": token]), origin: origin)
    }

    private static func signupEnrollment(_ reply: (body: [String: Any], setCookie: String?), origin: String) throws -> SignupEnrollment {
        let enrollment = reply.body["enrollment"] as? [String: Any]
        guard enrollment?["purpose"] as? String == "register" else {
            throw AuthError.message("This link belongs to a different account flow. Request a new link.")
        }
        guard let email = enrollment?["email"] as? String, let cookie = enrollmentToken(setCookie: reply.setCookie) else {
            throw AuthError.message("Unexpected reply from HushOS.")
        }
        return SignupEnrollment(email: email, origin: origin, token: cookie)
    }

    /*
     * Creates the account; returns its user id. The caller signs in next. The one thing stored is
     * WordsWaiting, set before the account is sent: if the server makes it but its answer is lost,
     * the words still come first at the next sign-in, wherever it happens on this phone.
     */
    public static func register(_ enrollment: SignupEnrollment, name: String, password: String) async throws -> String {
        let origin = enrollment.origin
        let registration = try opaqueStartRegistration(password: password)
        let challenge = try await recoveryRequest(origin, "/api/auth/register/start", body: ["registrationRequest": registration.request],
                                                  enrollment: enrollment.token).body
        guard let userId = challenge["userId"] as? String, let registrationResponse = challenge["registrationResponse"] as? String else {
            throw AuthError.message("Unexpected reply from HushOS.")
        }
        let registered = try opaqueFinishRegistration(password: password, state: registration.state, registrationResponse: registrationResponse)
        let made = try accountCreate(userId: userId, exportKey: registered.exportKey, identityV3: false)
        let sealed = made.envelope
        WordsWaiting.set(userId: userId)
        _ = try await recoveryRequest(origin, "/api/auth/register/finish", body: [
            "name": name,
            "registrationRecord": registered.record,
            "envelope": [
                "envelopeVersion": sealed.envelopeVersion, "keyVersion": sealed.keyVersion, "credentialVersion": sealed.credentialVersion,
                "wrappingSalt": sealed.wrappingSalt, "wrappingNonce": sealed.wrappingNonce, "encryptedKey": sealed.encryptedKey,
            ],
            "recovery": json(made.recovery),
            "identity": json(made.identity),
            "workspace": ["id": made.workspaceId, "grant": json(made.grant)],
        ], enrollment: enrollment.token)
        return userId
    }
}

/*
 * What sign-up checks before anything is sent, in the web's words (apps/web/src/lib/platform/form.ts).
 * The password rule matters most: OPAQUE means the server never sees the password, so this is
 * the only check there is. Lengths count UTF-16 units, as JavaScript's `length` does
 * (packages/crypto checkPassword), so a password the web refuses is refused here; Swift's
 * `count` (grapheme clusters) would let a short password of emoji through.
 */
public enum SignupRules {
    public static let passwordMin = 12
    public static let passwordMax = 128
    public static let nameMax = 100

    public static func email(_ value: String) -> String? {
        let address = value.trimmingCharacters(in: .whitespacesAndNewlines)
        let shaped = address.range(of: #"^[^\s@]+@[^\s@]+\.[^\s@]+$"#, options: .regularExpression) != nil
        return address.utf16.count > 254 || !shaped ? "Enter an email address like name@example.com." : nil
    }

    public static func name(_ value: String) -> String? {
        let name = value.trimmingCharacters(in: .whitespacesAndNewlines)
        if name.isEmpty { return "Enter your name." }
        return name.utf16.count > nameMax ? "Use no more than \(nameMax) characters." : nil
    }

    public static func password(_ value: String) -> String? {
        let length = value.utf16.count
        if length < passwordMin { return "Use at least \(passwordMin) characters." }
        return length > passwordMax ? "Use no more than \(passwordMax) characters." : nil
    }
}

/*
 * A new account's words this phone made and hasn't seen checked: set when the account is
 * created (before any session exists), cleared when the check finishes or the server says the
 * words are saved. In `local/`, not `state/`: signing in to the new account claims the phone for
 * it and wipes `state/`. Keyed by user id, so another account signing in here is never held.
 */
public enum WordsWaiting {
    private static var file: URL { Unbacked.local.appendingPathComponent("words-waiting.json") }

    public static func set(userId: String) {
        guard let data = try? JSONEncoder().encode(userId.lowercased()) else { return }
        try? data.write(to: file, options: .atomic)
    }

    public static func clear() { try? FileManager.default.removeItem(at: file) }

    public static func isWaiting(for userId: String) -> Bool {
        guard let data = try? Data(contentsOf: file), let owner = try? JSONDecoder().decode(String.self, from: data) else { return false }
        return owner == userId.lowercased()
    }
}
