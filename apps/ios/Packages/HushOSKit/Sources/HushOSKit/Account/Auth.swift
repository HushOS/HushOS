import Foundation
import HushOSCore
#if canImport(UIKit)
import UIKit
#endif

public struct SessionUser: Codable, Sendable, Equatable {
    public let id: String
    public let name: String
    public let email: String
    public let credentialVersion: UInt64
    public let role: String

    public init(id: String, name: String, email: String, credentialVersion: UInt64, role: String) {
        self.id = id
        self.name = name
        self.email = email
        self.credentialVersion = credentialVersion
        self.role = role
    }

    /* The login reply and the session route agree on `id`, `name` and `email`; the rest may be absent. */
    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        name = try container.decodeIfPresent(String.self, forKey: .name) ?? ""
        email = try container.decodeIfPresent(String.self, forKey: .email) ?? ""
        credentialVersion = try container.decodeIfPresent(UInt64.self, forKey: .credentialVersion) ?? 0
        role = try container.decodeIfPresent(String.self, forKey: .role) ?? "member"
    }
}

public enum AuthError: Error, LocalizedError, Sendable, Equatable {
    /* What a request that got no answer says: callers that must tell no answer from a refusal compare with it. */
    public static let unreachable = "Couldn’t reach HushOS. Check your connection and try again."

    case message(String)
    case wrongPassword
    case noSession
    /* The server refused a write based on a version that is no longer current (409). */
    case conflict(String)
    /* The server no longer knows this session (401): signed out elsewhere, a password change, or expiry. */
    case sessionEnded(session: String? = nil)

    public var errorDescription: String? {
        switch self {
        case .message(let text): return text
        case .wrongPassword: return "That email and password don’t match. Check them and try again."
        case .noSession: return "Signed in, but the session was not returned."
        case .conflict(let text): return text
        case .sessionEnded: return "Your session ended. Sign in again."
        }
    }
}

/* The session a refusal (a 401) was for, by its tag; nil when the error isn't one or doesn't say. */
public func refusedSession(_ error: Error) -> String? {
    switch error {
    case DriveAPIError.notAuthenticated(let session): return session
    case AuthError.sessionEnded(let session): return session
    default: return nil
    }
}

/*
 * Whether a failure ends `current`, the session in use now: a 401 sent under another session (one
 * that ended before this one began, answering late) is stale and ends nothing; one that doesn't
 * say which session it was for is taken as this one's.
 */
public func endsSession(_ error: Error, current: SharedKeychain.Session?) -> Bool {
    guard endsSession(error) else { return false }
    guard let refused = refusedSession(error), let current else { return true }
    return refused == current.tag
}

/* Whether a request failed because the session is gone (a 401 from the Drive API or the account API): sign-in, not a retry. */
public func endsSession(_ error: Error) -> Bool {
    if case DriveAPIError.notAuthenticated = error { return true }
    if case AuthError.sessionEnded = error { return true }
    return false
}

/*
 * OPAQUE sign-in against the HushOS API, entirely native: the Rust core runs
 * the client steps; the session cookie the server sets goes to the shared
 * keychain; a device bundle is made when there is none for this user and
 * credential, so the Files extensions can open the account key afterwards.
 */
public enum Auth {
    private struct Reply {
        let body: [String: Any]
        let cookie: String?
        /* The body as it arrived, for the core to read. */
        let text: String
    }

    /* A reply as it arrived: the status, the body as text for the core to read, and the session cookie if one came. */
    struct RawReply {
        let status: Int
        let text: String
        let body: [String: Any]
        let cookie: String?
    }

    /* Sends and returns whatever came back, any status; throws only when nothing did. */
    static func send(_ origin: String, _ path: String, _ body: [String: Any], cookie: String? = nil) async throws -> RawReply {
        guard let url = URL(string: origin + path) else { throw AuthError.message("Bad HushOS address.") }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.httpShouldHandleCookies = false
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(origin, forHTTPHeaderField: "Origin")
        request.setValue(DriveAPI.clientHeader, forHTTPHeaderField: "HushOS-Client")
        if let cookie { request.setValue(cookie, forHTTPHeaderField: "Cookie") }
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        request.timeoutInterval = 30
        let (data, response): (Data, URLResponse)
        do {
            (data, response) = try await URLSession(configuration: testTransport ?? .ephemeral).data(for: request)
        } catch {
            if ErrorWords.isCancellation(error) { throw CancellationError() }
            throw AuthError.message(AuthError.unreachable)
        }
        let http = response as? HTTPURLResponse
        let parsed = (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
        return RawReply(
            status: http?.statusCode ?? 0, text: String(data: data, encoding: .utf8) ?? "", body: parsed,
            cookie: sessionToken(setCookie: http?.value(forHTTPHeaderField: "Set-Cookie"))
        )
    }

    private static func post(_ origin: String, _ path: String, _ body: [String: Any], cookie: String? = nil) async throws -> Reply {
        let reply = try await send(origin, path, body, cookie: cookie)
        guard (200 ..< 300).contains(reply.status) else {
            throw AuthError.message(reply.body["message"] as? String ?? "Something went wrong. Try again in a moment.")
        }
        return Reply(body: reply.body, cookie: reply.cookie, text: reply.text)
    }

    /*
     * The session token in a Set-Cookie header, or nil. Several cookies arrive joined by
     * commas; attributes follow a semicolon. Sign-out answers with the cookie cleared
     * ("hushos-session="): an empty value is no session.
     */
    static func sessionToken(setCookie header: String?) -> String? {
        guard let header else { return nil }
        var token: String?
        for cookie in header.components(separatedBy: ",") {
            // The name=value pair comes first; anything after the first semicolon is an attribute.
            guard let pair = cookie.split(separator: ";", maxSplits: 1, omittingEmptySubsequences: false).first else { continue }
            let trimmed = pair.trimmingCharacters(in: .whitespaces)
            guard let equals = trimmed.firstIndex(of: "=") else { continue }
            let name = trimmed[..<equals]
            guard name == "hushos-session" || name == "__Host-hushos-session" else { continue }
            let value = trimmed[trimmed.index(after: equals)...].trimmingCharacters(in: .whitespaces)
            token = value.isEmpty ? nil : value
        }
        return token
    }

    /*
     * Signs in, stores the session and (when needed) a new device memory; returns who signed in.
     * For callers with no step screen (the Files sign-in sheet, a new account's first sign-in): an
     * account that asks for a second step is told to sign in from the app.
     */
    @discardableResult
    public static func signIn(origin: String, email: String, password: String) async throws -> SessionUser {
        switch try await startSignIn(origin: origin, email: email, password: password, by: .person) {
        case .signedIn(let user): return user
        case .step: throw AuthError.message(StepWords.openApp)
        }
    }

    /* Where a sign-in stands after the password: signed in, or stopped at the account's second step. */
    public enum SignIn: Sendable {
        case signedIn(SessionUser)
        case step(PendingSignIn)
    }

    /*
     * The password's half of a sign-in (docs/two-step-design.md 4). `twoStep: 1` says this build can
     * answer a second step; an account that has one gets no session, no cookie and no envelope here,
     * only the step, and what the password opened waits in `PendingSignIn` for the answer. The reply
     * is read whole by the core: one that is neither the session nor the step is `StepError.lost`.
     * `asksDevice`: whether the caller can ask another device (`namedAtSignIn`).
     */
    public static func startSignIn(origin: String, email: String, password: String, by: SignInBy, asksDevice: Bool = true) async throws -> SignIn {
        switch try await passwordHalf(origin: origin, email: email, password: password, by: by, asksDevice: asksDevice) {
        case .session(let reply, let exportKey, let advertised):
            return .signedIn(try await openSession(origin: origin, email: email, exportKey: exportKey, reply: reply, by: by, advertised: advertised))
        case .step(let pending):
            try by.require()
            return .step(pending)
        }
    }

    /*
     * A sign-in by a phone that holds the account's newest recovery phrase in memory (after its own
     * rotation or reset): a second step that names that phrase's recovery key is answered with it, so
     * nobody is sent to a step they would need those words for. A step that names another key is left
     * for the person, and so is one whose answer did not come back as a session.
     */
    public static func signInHolding(origin: String, email: String, password: String, phrase: String, recoverySalt: String, by: SignInBy) async throws -> SignIn {
        try await holding(try await startSignIn(origin: origin, email: email, password: password, by: by), phrase: phrase, recoverySalt: recoverySalt, by: by) { pending, proof in
            try await answerStep(pending, proof: proof, by: by)
        }
    }

    /*
     * `recoverySalt`: the held recovery key's own wrapping salt. The step names it only when that key is the account's.
     * `by` is asked before a step is handed back: showing one ends the session on the phone, which may be a newer one by now.
     */
    static func holding(_ taken: SignIn, phrase: String, recoverySalt: String, by: SignInBy, answer: (PendingSignIn, StepProof) async throws -> SessionUser) async throws -> SignIn {
        guard case .step(let pending) = taken else { return taken }
        guard let signing = pending.challenge.phrase, !recoverySalt.isEmpty, signing.wrappingSalt == recoverySalt,
              pending.challenge.methods.contains(.phrase),
              let signature = try? twoStepPhraseSign(phrase: phrase, wrappingSalt: signing.wrappingSalt, userId: signing.userId, stepToken: pending.challenge.token),
              let user = try? await answer(pending, .phrase(signature: signature))
        else {
            try by.require()
            return taken
        }
        return .signedIn(user)
    }

    /* What the password's half met, with nothing stored yet: the session's reply (whole, with its cookie), or the step. */
    enum Met {
        case session(RawReply, exportKey: Data, advertised: Bool)
        case step(PendingSignIn)
    }

    /*
     * `linkHost`: the host this build is associated with, which decides whether a passkey or security
     * key is named to this server (`passkeysUsable`). The extensions carry none and name no key.
     */
    static func passwordHalf(origin: String, email: String, password: String, by: SignInBy, linkHost: String? = Passkeys.linkHost, asksDevice: Bool = true) async throws -> Met {
        let opened = try await TypedPassword.open(password, in: nil) { _, request in
            try by.require()
            let begun = try await post(origin, "/api/auth/login/start", ["email": email, "startLoginRequest": request])
            guard let attemptToken = begun.body["attemptToken"] as? String, let loginResponse = begun.body["loginResponse"] as? String else {
                throw AuthError.message("Unexpected reply from HushOS.")
            }
            // Whether this server reads `twoStepMethods`: said in every `login/start` reply, for any address.
            return (loginResponse, (attemptToken: attemptToken, advertised: stepMethodsAdvertised(loginStartBody: begun.text)))
        }
        guard let opened else { throw AuthError.wrongPassword }
        return try await finishHalf(origin: origin, email: email, attemptToken: opened.challenge.attemptToken, request: opened.finish.request, exportKey: opened.finish.exportKey, by: by,
                                    advertised: opened.challenge.advertised, linkHost: linkHost, asksDevice: asksDevice)
    }

    /*
     * The finish itself. It ends the session this phone's device has at the server, so for the app's own sign-in the device key
     * is read first and `by` asked after, before each request: a session stored since is never the one it ends.
     */
    static func finishHalf(origin: String, email: String, attemptToken: String, request: String, exportKey: Data, by: SignInBy,
                           advertised: Bool, linkHost: String?, asksDevice: Bool) async throws -> Met {
        // The device key's proof, only for the account it was made for: the same device comes back.
        await DeviceRegistrations.shared.settled(SharedKeychain.session)
        let identity = SharedKeychain.deviceIdentity
        let proof = deviceProof(identity: identity, email: email, attemptToken: attemptToken)
        // The methods this phone can answer with, named only to a server that said it reads them. A rolling update can
        // answer `login/start` from a release that reads the field and `login/finish` from one whose schema refuses
        // it: refused there, nothing was looked at and the attempt is still good, so the same request goes once
        // more without the field.
        let reply = try await StepMethodsField.send(
            advert: advertised ? .advertised : .notAdvertised, named: namedAtSignIn(origin: origin, linkHost: linkHost, asksDevice: asksDevice),
            body: finishBody(attemptToken: attemptToken, finishRequest: request, device: proof), status: \.status
        ) { body in
            try by.require()
            return try await send(origin, "/api/auth/login/finish", body)
        }
        .reply
        switch signInReplyRead(status: UInt16(clamping: reply.status), body: reply.text) {
        case .done:
            // The session is its body and its cookie: without the cookie nothing was handed over, whatever the body says.
            guard reply.cookie != nil else { throw StepError.lost(StepWords.lostSignIn) }
            return .session(reply, exportKey: exportKey, advertised: advertised)
        case .step(let challenge):
            // What this sign-in would ask another device with: the key whose proof just went, or one made now.
            let deviceKey = challenge.methods.contains(.device) ? StepDeviceKey.forSignIn(proved: proof == nil ? nil : identity) : nil
            return .step(PendingSignIn(origin: origin, email: email, challenge: challenge, exportKey: exportKey, advertised: advertised, deviceKey: deviceKey))
        case .refused(let refusal, let message):
            // A wrong password and the limiter's 429 are a sign-in's own refusals, in the server's words as before.
            throw refusal == .other || refusal == .busy ? AuthError.message(message) : StepError.refused(refusal, message)
        case .lost:
            throw StepError.lost(StepWords.lostSignIn)
        }
    }

    /*
     * What a sign-in says it can answer beyond codes and the phrase (`twoStepMethods`): a passkey or
     * security key where this build can use one for the server, and always another device. A phone
     * the account knows asks it with its device key; one that has none yet makes it to ask with
     * (`StepDeviceKey`), so there is always a key to commit to. `asksDevice` is false for an app that has no screen to ask
     * one from (the Mac's), so the server offers what it can answer.
     */
    static func namedAtSignIn(origin: String, linkHost: String?, asksDevice: Bool = true) -> [String] {
        stepMethodsNamed(passkeys: passkeysUsable(serverOrigin: origin, linkHost: linkHost), device: asksDevice)
    }

    /*
     * What `login/finish` is sent. `twoStep: 1` says this build can answer a second step: without it
     * the server tells an account that has one to update, and nobody with the step could sign in here.
     * That field never changes (an older server's schema takes only `1`); what this phone can answer
     * beyond codes and the phrase goes in `twoStepMethods`, added by `StepMethodsField`.
     */
    static func finishBody(attemptToken: String, finishRequest: String, device: [String: String]?) -> [String: Any] {
        var body: [String: Any] = ["attemptToken": attemptToken, "finishLoginRequest": finishRequest, "twoStep": 1]
        if let device { body["device"] = device }
        return body
    }

    /*
     * The step's answer: on a right one the server answers exactly what `login/finish` answers
     * without a step, and the envelope opens under what the password gave. A wrong answer, an ended
     * step and a lost reply are thrown as `StepError`; `StepOutcome` says what the screen does next.
     */
    public static func answerStep(_ pending: PendingSignIn, proof: StepProof, by: SignInBy) async throws -> SessionUser {
        let body = try StepAnswer(token: pending.challenge.token, proof: proof).json()
        try by.require()
        let reply = try await send(pending.origin, "/api/auth/login/two-step", body)
        switch signInReplyRead(status: UInt16(clamping: reply.status), body: reply.text) {
        case .done:
            guard reply.cookie != nil else { throw StepError.lost(StepWords.lostAnswer(proof)) }
            return try await openSession(
                origin: pending.origin, email: pending.email, exportKey: pending.exportKey, reply: reply, by: by, advertised: pending.advertised, made: pending.deviceKey?.made
            )
        case .refused(let refusal, let message):
            throw StepError.refused(refusal, message)
        case .step, .lost:
            // Another step in place of the session is not this route's answer either.
            throw StepError.lost(StepWords.lostAnswer(proof))
        }
    }

    /*
     * Answers the step with what a press returned (`SignInStep.press`). A passkey or security key is
     * asked here, by `key`, and nowhere before: when it does not answer, this throws `KeyUnused` and
     * nothing is sent. `made` hears the answer before it goes, so a reply that is then lost can be
     * followed by the same answer, without asking the key twice.
     */
    public static func answerStep(
        _ pending: PendingSignIn, sending: StepSending, key: KeyAsker, isolation: isolated (any Actor)? = #isolation, made: (StepAnswer) -> Void = { _ in }
    ) async throws -> SessionUser {
        let answer = try await sending.answer(key: key)
        made(answer)
        return try await answerStep(pending, proof: answer.proof, by: .person)
    }

    /* The session's reply, whole (the core checked): the session and the device memory are stored, and the account returned. */
    /* `advertised`: what this sign-in's `login/start` said of `twoStepMethods`, kept for the session's changes once it is stored. */
    /* `made`: the device key this sign-in made to ask another device with, which the phone then registers (`registerDevice`). */
    /* The person may have signed out while the server was answering the app's own sign-in (`by`): nothing of the account comes back to the phone then. */
    static func openSession(
        origin: String, email: String, exportKey: Data, reply: RawReply, by: SignInBy, advertised: Bool? = nil, adverts: StepAdverts = .stored, made: DeviceSigningKey? = nil
    ) async throws -> SessionUser {
        guard let userJson = reply.body["user"] as? [String: Any] else { throw AuthError.message("Signed in, but HushOS returned no account.") }
        let user = try JSONDecoder().decode(SessionUser.self, from: JSONSerialization.data(withJSONObject: userJson))
        guard let envelopeJson = reply.body["envelope"] as? [String: Any] else { throw AuthError.message("Signed in, but HushOS returned no account key.") }
        guard let token = reply.cookie else { throw AuthError.noSession }
        let envelope = envelope(envelopeJson)
        // Made first and written with the session, in one step under the lock: written later, it could follow the account's wipe.
        let accountKey = try accountUnlock(userId: user.id, exportKey: exportKey, envelope: envelope)
        let memory = try deviceRemember(
            userId: user.id, accountKey: accountKey, keyVersion: envelope.keyVersion,
            credentialVersion: envelope.credentialVersion, deviceKeyId: UUID().uuidString.lowercased()
        )
        let device = reply.body["device"] as? [String: Any]
        let session = SharedKeychain.Session(origin: origin, token: token, userId: user.id)
        var stored = false
        do {
            try await land(AccountOwner(userId: user.id, origin: origin), by: by) {
                // A remembered device is kept (read after the claim, which removes another account's) only when it opens to this very
                // account key: one that doesn't would outlive every sign-in. Behind the app lock it can't be asked, and this sign-in,
                // made in the check's place, turns the lock off.
                let existing = try? AppLock.shared.device()
                let stands = existing.map { deviceStillOpens(deviceKey: $0.deviceKey, bundle: $0.bundle, userId: user.id, keyVersion: envelope.keyVersion,
                                                             credentialVersion: envelope.credentialVersion, accountKey: accountKey) } == true
                try AppLock.shared.signIn(stands ? nil : memory, person: { if case .person = by { true } else { false } }()) {
                    try SharedKeychain.write(SharedKeychain.configAccount, SharedKeychain.Config(origin: origin))
                    try SharedKeychain.write(SharedKeychain.sessionAccount, session)
                    stored = true
                }
            }
        } catch {
            if !stored, mayEnd(attached: device?["attached"] as? Bool, stored: SharedKeychain.sessionLookup) {
                await endSession(origin: origin, token: token)
            }
            throw error
        }
        // After the claim above, which wipes another account's state: this is the new session's.
        if let advertised { adverts.remember(advertised, for: origin) }
        // A device the proof did not bring back describes itself and gets a key; a failure waits for the next launch. The
        // drive opens meanwhile, but for an extension, which may be gone the moment its sign-in is done.
        if let device = SessionDevice(json: device) {
            let registering = await beginRegistering(device, as: session, email: user.email.isEmpty ? email : user.email, made: made)
            if Bundle.main.bundleURL.pathExtension == "appex" { _ = await registering.result }
        }
        return user
    }

    /* The account key as the password wraps it, from a sign-in's reply. */
    static func envelope(_ json: [String: Any]) -> AccountKeyEnvelope {
        AccountKeyEnvelope(
            envelopeVersion: UInt32(clamping: (json["envelopeVersion"] as? NSNumber)?.intValue ?? 0),
            keyVersion: (json["keyVersion"] as? NSNumber)?.uint64Value ?? 0,
            credentialVersion: (json["credentialVersion"] as? NSNumber)?.uint64Value ?? 0,
            wrappingSalt: json["wrappingSalt"] as? String ?? "",
            wrappingNonce: json["wrappingNonce"] as? String ?? "",
            encryptedKey: json["encryptedKey"] as? String ?? ""
        )
    }

    /*
     * Whether a session handed over and not stored is ended at the server, where it would stand in Devices signed in. On a
     * device made for this sign-in alone, or with nobody signed in here, it is. One this phone's key brought back (`attached`)
     * may be the stored session's, which ending this one would remove: left to run out.
     */
    static func mayEnd(attached: Bool?, stored: SharedKeychain.Lookup<SharedKeychain.Session>) -> Bool {
        if case .read(nil) = stored { return true }
        return attached == false
    }

    /*
     * A sign-in claims the phone and stores its session (`store`) in one step under `SessionLock`: before a wipe's last look,
     * or after the wipe. Another account's data goes before this one's session exists, and that account's session first, so
     * nothing still at work for it (a rollback mark, in this process or an extension) writes after the wipe. `waits`: an
     * extension (the Files sheet) that can't have the lock, or the last account's data gone, stores nothing (`SessionBusy`).
     * The app goes on without it: its sign-ins wait for its own wipes (`AppModel.wiping`), and the extension's part of one
     * (`AccountWipe.finishOwed`) is over long before the wait is. Neither signs in while what the last account kept is there
     * and couldn't be marked as owed (`AccountStore.claim`). `by`: asked first, under the lock; a no stores nothing.
     * `deleteAccount`: whether the last account's session and keys are gone. While the keychain keeps one, nobody signs in over
     * it (`SessionBusy`), as the claim would take away the mark that says its wipe is owed, and that session would open again.
     */
    static func land(_ owner: AccountOwner, in phone: AccountStore = .shared, by: SignInBy, waits: Bool = Bundle.main.bundleURL.pathExtension == "appex",
                     patience: Duration = .seconds(15), deleteAccount: () -> Bool = { SharedKeychain.deleteAccount() },
                     store: () throws -> Void) async throws {
        func step() throws {
            try by.require()
            if try phone.wouldWipe(owner), !deleteAccount() { throw SessionBusy() }
            try phone.claim(owner, whole: waits)
            // The session this one replaces (a re-sign-in after Change password or Rotate account key included) is closed first.
            SessionChange.closeLastSession()
            try store()
        }
        if try await SessionLock.hold(patience: patience, { _ in try step() }) != nil { return }
        if waits { throw SessionBusy() }
        try step()
    }

    /*
     * The device key's proof for `attemptToken`, when `identity` was made for the email being
     * signed in with; nil otherwise, so a phone shared by two people never tells the server that
     * one person's device is signing in as the other.
     */
    static func deviceProof(identity: SharedKeychain.DeviceIdentity?, email: String, attemptToken: String) -> [String: String]? {
        guard let identity, identity.emailHash == deviceEmailHash(email: email),
              let seed = try? base64urlDecode(value: identity.seed),
              let signature = try? deviceSessionSign(seed: seed, userId: identity.userId, deviceId: identity.deviceId, attemptToken: attemptToken)
        else { return nil }
        return ["id": identity.deviceId, "signature": signature]
    }

    /* The model's name ("iPhone 16 Pro", see DeviceModel), never the name its owner gave it. */
    public static func deviceName() async -> String {
        #if os(macOS)
        return "Mac"
        #else
        let pad = await MainActor.run { UIDevice.current.userInterfaceIdiom == .pad }
        return DeviceModel.name(identifier: DeviceModel.identifier(), pad: pad)
        #endif
    }

    /*
     * Registers the session's device with a key when it has not described itself yet, and keeps the
     * key. `made` is the key this phone made before it had a session, to ask another device with
     * (docs/two-step-design.md 12): that one is registered, so the key that was approved is the key
     * the phone has. Without one, a new key.
     */
    /* `session`: the one the server said `device` of. It is described, and its key kept, under that session and no other. */
    public static func registerDevice(if device: SessionDevice, as session: SharedKeychain.Session, email: String) async throws {
        try await beginRegistering(device, as: session, email: email).value
    }

    /* The same, on its way when this returns: the only one out for its session (`DeviceRegistrations`). */
    private static func beginRegistering(_ device: SessionDevice, as session: SharedKeychain.Session, email: String, made: DeviceSigningKey? = nil) async -> Task<Void, Error> {
        await DeviceRegistrations.shared.begin(session.tag) { try await describe(device, as: session, email: email, made: made) }
    }

    private static func describe(_ device: SessionDevice, as session: SharedKeychain.Session, email: String, made: DeviceSigningKey?) async throws {
        #if os(macOS)
        // Described without a key: a device with one is offered as the one to approve a sign-in on, and the Mac app has
        // nowhere to answer that yet. The server knows no kind for a Mac either (web, ios, android); its name says it.
        guard !device.registered else { return }
        _ = try await Devices.register(kind: "ios", name: await deviceName(), signingPublicKey: nil, as: session)
        return
        #else
        try await registerDevice(
            if: device, userId: session.userId, email: email, made: made, name: await deviceName(),
            register: { name, key in try await Devices.register(kind: "ios", name: name, signingPublicKey: key, as: session).id },
            store: { identity in await AccountWipe.keep(session) { try SharedKeychain.write(SharedKeychain.deviceIdentityAccount, identity) } }
        )
        #endif
    }

    static func registerDevice(
        if device: SessionDevice, userId: String, email: String, made: DeviceSigningKey?, name: String,
        register: (_ name: String, _ signingPublicKey: String) async throws -> String, store: (SharedKeychain.DeviceIdentity) async throws -> Void
    ) async throws {
        guard !device.registered else { return }
        let key = try made ?? deviceSigningCreate()
        let id = try await register(name, base64urlEncode(bytes: key.publicKey))
        try await store(SharedKeychain.DeviceIdentity(userId: userId, emailHash: deviceEmailHash(email: email), deviceId: id, seed: base64urlEncode(bytes: key.seed)))
    }

    /* What the server says about the stored session: whose it is and its device, gone, or gone because its device was removed. */
    public enum SessionCheck: Sendable, Equatable {
        case signedIn(SessionUser, SessionDevice?)
        case ended
        case removed
    }

    /*
     * An answer other than 200. The server answers every session, dead or removed included, with 200
     * (`user: null` when it's over), so anything else came from something in the way: an error on its
     * side, a deploy, a proxy or CDN. Thrown, as when HushOS can't be reached, so callers keep the
     * stored session and the drive as if offline, as the web does: nothing but the server's own
     * answer signs anyone out.
     */
    public struct SessionUnavailable: Error, Equatable {
        public let status: Int
    }

    public static func checkSession() async throws -> SessionCheck {
        guard let session = SharedKeychain.session else { return .ended }
        return try await checkSession(session)
    }

    /* The one answer that decides a session, and is kept for every process (SessionVerdicts). `within`: the whole wait, however slowly something answers. */
    public static func checkSession(_ session: SharedKeychain.Session, within limit: TimeInterval = 20, transport: URLSessionConfiguration? = nil) async throws -> SessionCheck {
        guard let url = URL(string: session.origin + "/api/auth/session") else { return .ended }
        var request = URLRequest(url: url)
        request.httpShouldHandleCookies = false
        let cookieName = session.origin.hasPrefix("https:") ? "__Host-hushos-session" : "hushos-session"
        request.setValue("\(cookieName)=\(session.token)", forHTTPHeaderField: "Cookie")
        request.setValue(session.origin, forHTTPHeaderField: "Origin")
        request.setValue(DriveAPI.clientHeader, forHTTPHeaderField: "HushOS-Client")
        request.timeoutInterval = limit
        let configuration = (transport ?? testTransport ?? .ephemeral).copy() as! URLSessionConfiguration
        configuration.timeoutIntervalForResource = limit
        let heard = SessionVerdicts.suspensions(session)
        let (data, response) = try await URLSession(configuration: configuration).data(for: request)
        guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        guard http.statusCode == 200 else { throw SessionUnavailable(status: http.statusCode) }
        let check = try SessionCheck(body: data)
        switch check {
        case .signedIn:
            // What was heard before it was asked is answered; a 401 since stands until it is asked again.
            SessionVerdicts.record(.good, session)
            SessionVerdicts.lift(heard, session)
        case .ended: SessionVerdicts.record(.ended, session)
        case .removed: SessionVerdicts.record(.removed, session)
        }
        return check
    }

    /* Whether `session` is in use, the server asked first (for a few seconds) when a 401 has suspended it. */
    public static func settled(_ session: SharedKeychain.Session) async -> Bool {
        if SessionVerdicts.of(session) == .suspended { _ = try? await checkSession(session, within: SessionLaunch.patience) }
        return SharedKeychain.inUse(session) != nil
    }

    /* Who the stored session belongs to, or nil when it is gone. */
    public static func currentUser() async throws -> SessionUser? {
        if case let .signedIn(user, _) = try await checkSession() { return user }
        return nil
    }

    /* Ends a session by its token alone, touching nothing this phone has stored. Best effort: it runs out by itself otherwise. */
    public static func endSession(origin: String, token: String) async {
        let cookieName = origin.hasPrefix("https:") ? "__Host-hushos-session" : "hushos-session"
        _ = try? await send(origin, "/api/auth/logout", [:], cookie: "\(cookieName)=\(token)")
    }
}
