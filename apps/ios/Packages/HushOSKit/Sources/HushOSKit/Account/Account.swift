import Foundation
import HushOSCore

/*
 * `/api/auth/storage`. While the account's own files draw from a family's pool
 * (docs/families-shared-pool.md 3.1) the figures are the pool's, counted part by
 * part in whole GiB so they give away no one member's usage (3.9), and `pool`
 * names the family; on the account's own allowance, or on a server older than
 * the pool or without billing, `pool` is null or absent.
 */
public struct StorageAllowance: Codable, Sendable {
    public let workspaceId: String
    public let quotaBytes: String
    public let usedBytes: String
    /* Files and the Trash alone; nil from a server that keeps no earlier versions longer. */
    public let filesBytes: String?
    /* Earlier versions go by themselves when room is needed: then only the two above take any. */
    public let versionsMakeRoom: Bool
    public let reservedBytes: String
    public let availableBytes: String
    public let pool: StoragePool?
    /* While `pool` is set: what the account's own files take, exact, and what they may still take as an upload begin checks it. */
    public let ownUsedBytes: String?
    public let ownFilesBytes: String?
    public let ownFreeBytes: String?
    public var quota: Int64 { Int64(quotaBytes) ?? 0 }
    /* What takes room: earlier versions too, unless the server says that they make it. */
    public var used: Int64 { Int64(versionsMakeRoom ? filesBytes ?? usedBytes : usedBytes) ?? 0 }
    /* The same of this account's own files, which in a pool are only a part of it. */
    public var own: Int64 { ownUsedBytes.map { Int64(versionsMakeRoom ? ownFilesBytes ?? $0 : $0) ?? 0 } ?? used }
    /*
     * What an upload can still take, as the server checks it. Never quota less used: in a pool
     * the server leaves other members' uploads in flight out of `usedBytes` (they would give
     * away one member's activity) and takes them off `availableBytes` only.
     */
    public var free: Int64 { max(0, Int64(availableBytes) ?? 0) }

    private enum CodingKeys: String, CodingKey { case workspaceId, quotaBytes, usedBytes, filesBytes, versionsMakeRoom, reservedBytes, availableBytes, pool, own }
    private struct Own: Codable {
        let usedBytes: String
        var filesBytes: String?
        var freeBytes: String?
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        workspaceId = try container.decode(String.self, forKey: .workspaceId)
        quotaBytes = try container.decode(String.self, forKey: .quotaBytes)
        usedBytes = try container.decode(String.self, forKey: .usedBytes)
        filesBytes = try container.decodeIfPresent(String.self, forKey: .filesBytes)
        versionsMakeRoom = try container.decodeIfPresent(Bool.self, forKey: .versionsMakeRoom) ?? false
        reservedBytes = try container.decode(String.self, forKey: .reservedBytes)
        availableBytes = try container.decode(String.self, forKey: .availableBytes)
        // A pool this build can't read is no pool: the figures still show, under today's words,
        // rather than the whole allowance failing to decode and the card going blank.
        pool = (try? container.decodeIfPresent(StoragePool.self, forKey: .pool)) ?? nil
        let own = (try? container.decodeIfPresent(Own.self, forKey: .own)) ?? nil
        ownUsedBytes = own?.usedBytes
        ownFilesBytes = own?.filesBytes
        ownFreeBytes = own?.freeBytes
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(workspaceId, forKey: .workspaceId)
        try container.encode(quotaBytes, forKey: .quotaBytes)
        try container.encode(usedBytes, forKey: .usedBytes)
        try container.encodeIfPresent(filesBytes, forKey: .filesBytes)
        try container.encode(versionsMakeRoom, forKey: .versionsMakeRoom)
        try container.encode(reservedBytes, forKey: .reservedBytes)
        try container.encode(availableBytes, forKey: .availableBytes)
        try container.encodeIfPresent(pool, forKey: .pool)
        try container.encodeIfPresent(ownUsedBytes.map { Own(usedBytes: $0, filesBytes: ownFilesBytes, freeBytes: ownFreeBytes) }, forKey: .own)
    }
}

/* The family whose pool the storage figures are. Both fields must be there and not empty. */
public struct StoragePool: Codable, Sendable, Equatable {
    public let groupId: String
    public let name: String

    private enum CodingKeys: String, CodingKey { case groupId, name }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        groupId = try container.decode(String.self, forKey: .groupId)
        name = try container.decode(String.self, forKey: .name)
        guard !groupId.isEmpty, !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw DecodingError.dataCorrupted(.init(codingPath: container.codingPath, debugDescription: "A pool names its family."))
        }
    }
}

public struct BillingSubscription: Codable, Sendable {
    public let productName: String
    public let status: String
    public let recurringInterval: String
    public let quotaBytes: String
    public let currentPeriodEnd: String
    public let cancelAtPeriodEnd: Bool
    /* When the plan ended; `/api/billing` keeps answering with the last plan after it ends. */
    public let endedAt: String?

    public var standing: PlanStanding { PlanStanding(status: status, endedAt: endedAt) }
}

/*
 * What a personal plan's status means, as the web's `planStanding`
 * (packages/billing/src/protocol.ts). Only a live plan (active, trialing, or
 * past_due while Polar retries a renewal) gives its storage and is the plan
 * Account names. `unpaid` and `incomplete` (a payment that never went through)
 * and `paused` haven't ended, since a payment or a resume brings them back, but
 * give nothing: the person is on Free meanwhile. An ended plan, `canceled`,
 * `incomplete_expired`, or a status Polar adds later is Free. A server that
 * records an unpaid plan as ended lands on Free too, never on "Renews".
 */
public enum PlanStanding: Sendable, Equatable {
    case live, paymentFailed, paused, ended

    public init(status: String, endedAt: String?) {
        if endedAt != nil {
            self = .ended
        } else {
            switch status {
            case "active", "trialing", "past_due": self = .live
            case "unpaid", "incomplete": self = .paymentFailed
            case "paused": self = .paused
            default: self = .ended
            }
        }
    }
}

/* The web's planTierName: "Family Pro (monthly)" is "Family Pro". */
func planTier(_ productName: String) -> String {
    productName.replacingOccurrences(of: #"\s*\((monthly|yearly|annual)\)\s*$"#, with: "", options: [.regularExpression, .caseInsensitive])
}

/* A personal plan Polar still holds that gives nothing: its payment failed, or it is paused. */
public struct LapsedPlan: Sendable, Equatable {
    /* "Pro", without an interval the product's name may end in ("Pro (monthly)"). */
    public let name: String
    public let paused: Bool

    init(_ subscription: BillingSubscription, paused: Bool) { self.init(productName: subscription.productName, paused: paused) }

    init(productName: String, paused: Bool) {
        let short = planTier(productName)
        name = short.isEmpty ? "Your plan" : short
        self.paused = paused
    }

    /* The card's line: "Pro’s payment didn’t go through", "Pro is paused". */
    public var line: String { paused ? "\(name) is paused" : "\(name)’s payment didn’t go through" }
    /* Whose room it is, for Plan and storage and Not enough room. */
    public var room: String { "You have Free’s storage for now." }
}

public struct BillingSummary: Codable, Sendable {
    public let enabled: Bool
    public let subscription: BillingSubscription?
    /* The family whose plan the storage comes from while pooled; absent on older servers. */
    public let family: BillingFamily?

    private enum CodingKeys: String, CodingKey { case enabled, subscription, family }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        enabled = try container.decode(Bool.self, forKey: .enabled)
        subscription = try container.decodeIfPresent(BillingSubscription.self, forKey: .subscription)
        family = (try? container.decodeIfPresent(BillingFamily.self, forKey: .family)) ?? nil
    }
}

/* The family whose plan a pooled person's storage comes from: a name that isn't blank, as for a pool. */
public struct BillingFamily: Codable, Sendable, Equatable {
    public let name: String
    public let planName: String?

    private enum CodingKeys: String, CodingKey { case name, planName }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        name = try container.decode(String.self, forKey: .name)
        planName = try container.decodeIfPresent(String.self, forKey: .planName)
        guard !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw DecodingError.dataCorrupted(.init(codingPath: container.codingPath, debugDescription: "A family has a name."))
        }
    }
}

/*
 * What Account says about the plan (docs/families-shared-pool.md 9). Read only,
 * as all billing on the phone is: no way to buy or change a plan here (App
 * Review 3.1.3(f), and Google Play the same).
 *
 * While the storage figures are a family's pool, the plan is the family's: its
 * name from `/api/billing`'s `family` ("Family plan" until that answers) and
 * the line "Shared with <family>" (no possessive: "The Lindqvists’s" reads badly). A personal subscription is never shown then,
 * since the person no longer draws from it (billing ends it, 5.1). Without a
 * readable `pool` it is the personal plan while it is live (PlanStanding), else
 * Free, with the lapsed plan's words when its payment failed or it is paused.
 */
public struct PlanDisplay: Sendable {
    /* The plan's name, the card's heading. */
    public let name: String
    /* "Shared with Lindqvist family" while pooled, else nil. */
    public let source: String?
    /* The family's name while pooled, for labels that would otherwise read as the person's own. */
    public let family: String?
    /* The live personal plan whose renewal and status the card shows; nil while pooled, lapsed or ended. */
    public let subscription: BillingSubscription?
    /* The personal plan that gives nothing until it is paid for or resumed; nil while pooled. */
    public let lapsed: LapsedPlan?

    public init(allowance: StorageAllowance?, billing: BillingSummary?) {
        // The storage answer decides; the billing one only when storage didn't answer at all,
        // so a failed read never puts back a personal plan the person no longer draws from.
        let family = allowance.map { $0.pool?.name } ?? billing?.family?.name
        if let family {
            let planName = billing?.family?.planName?.trimmingCharacters(in: .whitespacesAndNewlines)
            name = planName.flatMap { $0.isEmpty ? nil : $0 } ?? "Family plan"
            source = "Shared with \(family)"
            self.family = family
            subscription = nil
            lapsed = nil
        } else {
            source = nil
            self.family = nil
            let personal = billing?.subscription
            switch (personal, personal?.standing) {
            case (let plan?, .live):
                name = plan.productName
                subscription = plan
                lapsed = nil
            case (let plan?, .paymentFailed), (let plan?, .paused):
                name = "Free"
                subscription = nil
                lapsed = LapsedPlan(plan, paused: plan.standing == .paused)
            default:
                name = "Free"
                subscription = nil
                lapsed = nil
            }
        }
    }
}

/*
 * The account beyond the drive: the name, the plan and its storage, the
 * password, and deletion. Password changes and deletion prove the password
 * with OPAQUE in the core; the account key is opened with the old password
 * and sealed again under the new one, so the server never sees either.
 */
extension Auth {
    private struct Reply2 { let body: [String: Any] }

    /* Tests: a session and transport in place of the keychain's and the network. */
    nonisolated(unsafe) static var testSession: SharedKeychain.Session?
    nonisolated(unsafe) static var testTransport: URLSessionConfiguration?

    /* The session a change would be sent under now, or none: for a change that waits its turn (PasswordTurn). */
    static var currentSession: SharedKeychain.Session? { testSession ?? SharedKeychain.session }

    static func session() throws -> SharedKeychain.Session {
        if let testSession { return testSession }
        guard let session = SharedKeychain.session else { throw AuthError.message("Sign in first.") }
        return session
    }

    /*
     * `as` names the session to send: a vault's own, so what it writes never goes out under another account's.
     * `whole` is for a change that may carry a second step: its 200 must be the server's own JSON object, or
     * the reply is lost (`StepError.lost`) and nothing says whether the change went through; so is a 5xx that
     * does not name `step-unavailable`. A refusal that names a step's code is thrown as `StepError.refused`
     * from any route, in the server's words.
     */
    static func call(_ path: String, method: String = "GET", body: [String: Any]? = nil, as owner: SharedKeychain.Session? = nil,
                     whole: Bool = false, lost: String = StepWords.lostChange) async throws -> [String: Any] {
        let reply = try await request(path, method: method, body: body, as: owner)
        if let refusal = refusal(reply, whole: whole, lost: lost) { throw refusal }
        if whole, stepChangeReplyRead(status: UInt16(clamping: reply.status), body: reply.text) != .done { throw StepError.lost(lost) }
        return reply.body
    }

    /* What a reply that is not a success is thrown as (`call`'s rule, for a route that reads its own 200); nil for a 2xx. */
    static func refusal(_ reply: SessionReply, whole: Bool, lost: String) -> Error? {
        guard !(200 ..< 300).contains(reply.status) else { return nil }
        let read = stepChangeReplyRead(status: UInt16(clamping: reply.status), body: reply.text)
        if case .refused(let refusal, let message) = read, StepError.named(refusal) { return StepError.refused(refusal, message) }
        // A server error without the step's code (a 503 from something in the way): the change may have gone through.
        if whole, read == .lost, reply.status >= 500 { return StepError.lost(lost) }
        if reply.status == 401 { return AuthError.sessionEnded(session: reply.session.tag) }
        if let waits = FilesWaiting(status: reply.status, body: reply.body) { return waits }
        if reply.status == 409 { return AuthError.conflict(reply.body["message"] as? String ?? "This changed on another device. Try again.") }
        return AuthError.message(reply.body["message"] as? String ?? "Something went wrong. Try again in a moment.")
    }

    struct SessionReply {
        let status: Int
        let text: String
        let body: [String: Any]
        let session: SharedKeychain.Session
    }

    /*
     * Sends under the session and returns whatever came back, any status; throws only when nothing did. For a pass of photo
     * backup only while that may work, as `DriveAPI` does (`BackupTurn.mayWork`).
     */
    static func request(_ path: String, method: String = "GET", body: [String: Any]? = nil, as owner: SharedKeychain.Session? = nil) async throws -> SessionReply {
        let session = try owner ?? session()
        guard !SessionVerdicts.isOut(session) else { throw AuthError.sessionEnded(session: session.tag) }
        guard let url = URL(string: session.origin + path) else { throw AuthError.message("Bad HushOS address.") }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.httpShouldHandleCookies = false
        let cookieName = session.origin.hasPrefix("https:") ? "__Host-hushos-session" : "hushos-session"
        request.setValue("\(cookieName)=\(session.token)", forHTTPHeaderField: "Cookie")
        request.setValue(session.origin, forHTTPHeaderField: "Origin")
        request.setValue(DriveAPI.clientHeader, forHTTPHeaderField: "HushOS-Client")
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        request.timeoutInterval = 30
        try BackupTurn.current?.mayWork()
        let (data, response): (Data, URLResponse)
        // A second step's refusal, which says nothing of the session, is told by its body, and only to a write.
        let hears = Hears401(session)
        do {
            (data, response) = try await URLSession(configuration: testTransport ?? .ephemeral).data(for: request, delegate: method == "GET" ? hears : nil)
        } catch {
            // Left (the sheet closed, the task ended): a cancellation, never "couldn't reach".
            if ErrorWords.isCancellation(error) { throw CancellationError() }
            throw AuthError.message(AuthError.unreachable)
        }
        let parsed = (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
        let reply = SessionReply(status: (response as? HTTPURLResponse)?.statusCode ?? 0, text: String(data: data, encoding: .utf8) ?? "", body: parsed, session: session)
        // A second step's own refusal says nothing of the session (`refusal`'s rule).
        if case .refused(let refusal, _) = stepChangeReplyRead(status: UInt16(clamping: reply.status), body: reply.text), StepError.named(refusal) { return reply }
        hears.heard(reply.status)
        return reply
    }

    /*
     * A security change or a deletion the server says it made: `{ "success": true }`, as the web's
     * `readDone` reads it. Any other 200 says nothing either way, and is a lost reply.
     */
    static func done(_ reply: [String: Any], lost: String) throws {
        guard (reply["success"] as AnyObject) === kCFBooleanTrue else { throw StepError.lost(lost) }
    }

    public static func updateName(_ name: String) async throws -> SessionUser {
        let reply = try await call("/api/auth/profile", method: "POST", body: ["name": name])
        guard let user = reply["user"] as? [String: Any] else { throw AuthError.message("HushOS returned no account.") }
        return try JSONDecoder().decode(SessionUser.self, from: JSONSerialization.data(withJSONObject: user))
    }

    /* `owner`: the session to ask as (a store's own), not whichever the keychain holds by then. */
    public static func storage(as owner: SharedKeychain.Session? = nil) async throws -> StorageAllowance {
        let reply = try await call("/api/auth/storage", as: owner)
        guard let storage = reply["storage"] as? [String: Any] else { throw AuthError.message("HushOS returned no storage allowance.") }
        return try JSONDecoder().decode(StorageAllowance.self, from: JSONSerialization.data(withJSONObject: storage))
    }

    public static func billing(as owner: SharedKeychain.Session? = nil) async throws -> BillingSummary {
        let reply = try await call("/api/billing", as: owner)
        return try JSONDecoder().decode(BillingSummary.self, from: JSONSerialization.data(withJSONObject: reply))
    }

    private static func envelope(from json: [String: Any]) -> AccountKeyEnvelope {
        AccountKeyEnvelope(
            envelopeVersion: UInt32((json["envelopeVersion"] as? NSNumber)?.intValue ?? 0),
            keyVersion: (json["keyVersion"] as? NSNumber)?.uint64Value ?? 0,
            credentialVersion: (json["credentialVersion"] as? NSNumber)?.uint64Value ?? 0,
            wrappingSalt: json["wrappingSalt"] as? String ?? "",
            wrappingNonce: json["wrappingNonce"] as? String ?? "",
            encryptedKey: json["encryptedKey"] as? String ?? ""
        )
    }

    /*
     * The old password opens the account key; the new one seals it again one credential version up.
     * `twoStep` is the second step's answer, for an account that has it on: without one the server
     * refuses with `two-step` (`StepError.refused(.required, …)`) and nothing changes. `asked`: the session it was asked
     * under, read before anything waits; all of it goes out under that one.
     */
    public static func changePassword(as asked: SharedKeychain.Session, current: String, new: String, twoStep: StepAnswer? = nil) async throws {
        try await PasswordTurn.take()
        defer { PasswordTurn.shared.leaveSoon() }
        AppLock.shared.beginChange()
        defer { AppLock.shared.endChange() }
        let registration = try opaqueStartRegistration(password: new)
        let opened = try await TypedPassword.open(current, in: asked) { _, request in
            let challenge = try await call("/api/auth/security/start", method: "POST", body: [
                "action": "password", "startLoginRequest": request, "registrationRequest": registration.request,
            ], as: asked)
            guard let loginResponse = challenge["loginResponse"] as? String else { throw AuthError.message("Unexpected reply from HushOS.") }
            return (loginResponse, challenge)
        }
        guard let opened else { throw AuthError.message("That isn’t your current password.") }
        // Against the one that opened the account, which may be the typed one cut: no change, so nothing is sent and no device signed out.
        if new.precomposedStringWithCanonicalMapping == opened.password.precomposedStringWithCanonicalMapping {
            throw AuthError.message("Choose a password you haven’t used here.")
        }
        let (challenge, finish) = (opened.challenge, opened.finish)
        guard let attemptToken = challenge["attemptToken"] as? String,
              let registrationResponse = challenge["registrationResponse"] as? String, let userId = challenge["userId"] as? String,
              let envelopeJson = challenge["envelope"] as? [String: Any]
        else { throw AuthError.message("Unexpected reply from HushOS.") }
        let old = envelope(from: envelopeJson)
        let accountKey = try accountUnlock(userId: userId, exportKey: finish.exportKey, envelope: old)
        let registered = try opaqueFinishRegistration(password: new, state: registration.state, registrationResponse: registrationResponse)
        let sealed = try accountSeal(userId: userId, exportKey: registered.exportKey, accountKey: accountKey, keyVersion: old.keyVersion, credentialVersion: old.credentialVersion + 1)
        var body: [String: Any] = [
            "action": "password", "attemptToken": attemptToken, "finishLoginRequest": finish.request,
            "registrationRecord": registered.record,
            "envelope": [
                "envelopeVersion": sealed.envelopeVersion, "keyVersion": sealed.keyVersion, "credentialVersion": sealed.credentialVersion,
                "wrappingSalt": sealed.wrappingSalt, "wrappingNonce": sealed.wrappingNonce, "encryptedKey": sealed.encryptedKey,
            ],
        ]
        // No replacement session is asked for (`keepSession`): this phone signs in again, and is asked for the step.
        if let twoStep { body["twoStep"] = try twoStep.json() }
        // Another account signed in through the Files app while the challenge was out: nothing of this one's is changed any more.
        try SignInBy.change(asked).require()
        try done(try await call("/api/auth/security/finish", method: "POST", body: body, as: asked, whole: true, lost: StepWords.lostSaved), lost: StepWords.lostSaved)
        // The device memory names the credential version; remember the account key under the new one.
        let memory = try deviceRemember(userId: userId, accountKey: accountKey, keyVersion: sealed.keyVersion, credentialVersion: sealed.credentialVersion, deviceKeyId: UUID().uuidString.lowercased())
        // Not if the person signed out while the server was answering: no key of the account comes back then.
        try await AccountWipe.ifHere(asked) { try AppLock.shared.write(memory) }
    }

    /*
     * Proves the password once more, then the server removes the account; what is on this phone is the caller's to wipe
     * (`AppModel.deleted`). `waiting`: what they were told waits in the folders that go with it, sent through links; with more
     * there the server refuses (`FilesWaiting`). `endLinks`: turn those links off first, only once they were asked again.
     */
    public static func deleteAccount(password: String, twoStep: StepAnswer? = nil, waiting: [WaitingTold] = [], endLinks: Bool = false) async throws {
        try await PasswordTurn.take()
        defer { PasswordTurn.shared.leaveSoon() }
        var (body, leaving) = try await TypedPassword.proof(password, from: "/api/auth/delete/start", wrong: "That isn’t your password.")
        if let twoStep { body["twoStep"] = try twoStep.json() }
        body["waiting"] = waiting.wire
        if endLinks { body["endLinks"] = true }
        try done(try await call("/api/auth/delete/finish", method: "POST", body: body, as: leaving, whole: true, lost: StepWords.lostDeleted), lost: StepWords.lostDeleted)
        // Owed from here, so the wipe happens even if the app stops before it.
        AccountStore.shared.owe(OwedWipe(leaving))
    }

    /* Recovery needs the recovery phrase and runs on the web for now. */
    public static func recoveryURL(origin: String) -> URL? { URL(string: origin + "/recover") }
    /* The signed-in server's policies (hushos.com's for the hosted service), opened in Safari; app=1 drops the site's links to plans. */
    public static func privacyURL(origin: String) -> URL? { URL(string: origin + "/privacy?app=1") }
    public static func termsURL(origin: String) -> URL? { URL(string: origin + "/terms?app=1") }
    public static func supportURL(origin: String) -> URL? { URL(string: origin + "/support?app=1") }

    // MARK: Key rotation

    /*
     * An identity envelope as the server stores it: version 1 (X25519 and Ed25519, an ML-KEM key
     * with its Ed25519 binding on most) or version 2 and 3 (all four halves and the keys statement's
     * hybrid signature, no binding).
     */
    static func identityEnvelope(from json: [String: Any]) -> IdentityEnvelope {
        let kem = (json["kem"] as? [String: Any]).map {
            IdentityKem(publicKey: $0["publicKey"] as? String ?? "", seedNonce: $0["seedNonce"] as? String ?? "",
                        encryptedSeed: $0["encryptedSeed"] as? String ?? "", signature: $0["signature"] as? String)
        }
        let mlDsa = (json["mlDsa"] as? [String: Any]).map {
            IdentityMlDsa(publicKey: $0["publicKey"] as? String ?? "", seedNonce: $0["seedNonce"] as? String ?? "",
                          encryptedSeed: $0["encryptedSeed"] as? String ?? "")
        }
        return IdentityEnvelope(
            version: UInt32((json["version"] as? NSNumber)?.intValue ?? 0),
            keyVersion: (json["keyVersion"] as? NSNumber)?.uint64Value ?? 0,
            wrappingSalt: json["wrappingSalt"] as? String ?? "",
            encryptionPublicKey: json["encryptionPublicKey"] as? String ?? "",
            encryptionPrivateKeyNonce: json["encryptionPrivateKeyNonce"] as? String ?? "",
            encryptedEncryptionPrivateKey: json["encryptedEncryptionPrivateKey"] as? String ?? "",
            signingPublicKey: json["signingPublicKey"] as? String ?? "",
            signingSeedNonce: json["signingSeedNonce"] as? String ?? "",
            encryptedSigningSeed: json["encryptedSigningSeed"] as? String ?? "",
            kem: kem,
            mlDsa: mlDsa,
            keysSignature: json["keysSignature"] as? String
        )
    }

    /* The envelope as the API takes it: a version 2 one carries no KEM binding, a version 1 one no ML-DSA half. */
    static func json(_ identity: IdentityEnvelope) -> [String: Any] {
        var out: [String: Any] = [
            "version": identity.version, "keyVersion": identity.keyVersion, "wrappingSalt": identity.wrappingSalt,
            "encryptionPublicKey": identity.encryptionPublicKey, "encryptionPrivateKeyNonce": identity.encryptionPrivateKeyNonce,
            "encryptedEncryptionPrivateKey": identity.encryptedEncryptionPrivateKey, "signingPublicKey": identity.signingPublicKey,
            "signingSeedNonce": identity.signingSeedNonce, "encryptedSigningSeed": identity.encryptedSigningSeed, "kem": NSNull(),
        ]
        if let kem = identity.kem {
            var half: [String: Any] = ["publicKey": kem.publicKey, "seedNonce": kem.seedNonce, "encryptedSeed": kem.encryptedSeed]
            if identity.version == 1, let signature = kem.signature { half["signature"] = signature }
            out["kem"] = half
        }
        if identity.version >= 2 {
            if let mlDsa = identity.mlDsa {
                out["mlDsa"] = ["publicKey": mlDsa.publicKey, "seedNonce": mlDsa.seedNonce, "encryptedSeed": mlDsa.encryptedSeed]
            }
            if let signature = identity.keysSignature { out["keysSignature"] = signature }
        }
        return out
    }

    static func recoveryEnvelope(from json: [String: Any]) -> RecoveryEnvelope {
        RecoveryEnvelope(
            version: UInt32((json["version"] as? NSNumber)?.intValue ?? 0),
            keyVersion: (json["keyVersion"] as? NSNumber)?.uint64Value ?? 0,
            recoveryVersion: (json["recoveryVersion"] as? NSNumber)?.uint64Value ?? 0,
            wrappingSalt: json["wrappingSalt"] as? String ?? "", wrappingNonce: json["wrappingNonce"] as? String ?? "",
            encryptedKey: json["encryptedKey"] as? String ?? "", backupNonce: json["backupNonce"] as? String ?? "",
            encryptedRecoveryKey: json["encryptedRecoveryKey"] as? String ?? "", publicKey: json["publicKey"] as? String ?? ""
        )
    }

    static func json(_ recovery: RecoveryEnvelope) -> [String: Any] {
        [
            "version": recovery.version, "keyVersion": recovery.keyVersion, "recoveryVersion": recovery.recoveryVersion,
            "wrappingSalt": recovery.wrappingSalt, "wrappingNonce": recovery.wrappingNonce, "encryptedKey": recovery.encryptedKey,
            "backupNonce": recovery.backupNonce, "encryptedRecoveryKey": recovery.encryptedRecoveryKey, "publicKey": recovery.publicKey,
        ]
    }

    static func grant(from json: [String: Any]) -> WorkspaceGrant {
        WorkspaceGrant(
            version: UInt32((json["version"] as? NSNumber)?.intValue ?? 0), workspaceId: json["workspaceId"] as? String ?? "",
            keyVersion: (json["keyVersion"] as? NSNumber)?.uint64Value ?? 0, workspaceKeyVersion: (json["workspaceKeyVersion"] as? NSNumber)?.uint64Value ?? 0,
            wrappingSalt: json["wrappingSalt"] as? String ?? "", wrappingNonce: json["wrappingNonce"] as? String ?? "", encryptedKey: json["encryptedKey"] as? String ?? ""
        )
    }

    static func json(_ grant: WorkspaceGrant) -> [String: Any] {
        [
            "version": grant.version, "workspaceId": grant.workspaceId, "keyVersion": grant.keyVersion, "workspaceKeyVersion": grant.workspaceKeyVersion,
            "wrappingSalt": grant.wrappingSalt, "wrappingNonce": grant.wrappingNonce, "encryptedKey": grant.encryptedKey,
        ]
    }

    /*
     * Every grant a rotation's challenge serves, under the new root. A family folder's self-grant
     * opens only as its family's, so it is rewrapped as one: the server names the family
     * (`groupId`), and a wrong or missing one makes the core refuse, never guess.
     */
    static func rewrapGrants(_ served: [[String: Any]], userId: String, oldRoot: Data, newRoot: Data, keyVersion: UInt64) throws -> [WorkspaceGrant] {
        try served.map { row in
            if let groupId = row["groupId"] as? String {
                return try areaSelfGrantRewrap(userId: userId, groupId: groupId, oldRoot: oldRoot, newRoot: newRoot, grant: grant(from: row), keyVersion: keyVersion)
            }
            return try workspaceGrantRewrap(userId: userId, oldRoot: oldRoot, newRoot: newRoot, grant: grant(from: row), keyVersion: keyVersion)
        }
    }

    /* The recovery key envelope the server keeps, and whether the person confirmed saving the phrase. */
    public static func recoveryKey(as owner: SharedKeychain.Session? = nil) async throws -> (envelope: RecoveryEnvelope, confirmed: Bool) {
        let reply = try await call("/api/auth/recovery-key", as: owner)
        guard let json = reply["recovery"] as? [String: Any] else { throw AuthError.message("This account has no recovery key.") }
        return (recoveryEnvelope(from: json), reply["confirmed"] as? Bool ?? false)
    }

    /*
     * Rotates the master key, as the web's "Rotate account key" does: a fresh account
     * key replaces the old one under the same password, the identity and every
     * workspace grant are sealed again under it, and a new recovery phrase is
     * minted. Files and shares do not change; the server ends every session,
     * so this signs in again.
     */
    /* A rotation's new recovery words, the key for the kit file, and what is known of the change. */
    public struct RotatedKeys {
        /* The account whose key was rotated, on its server, and its address: whoever this phone is signed in to by now. */
        public let owner: AccountOwner
        public let email: String
        public let phrase: String
        public let recovery: [String: Any]
        /* The new phrase's version, for recording that it was checked. */
        public let recoveryVersion: UInt64
        /*
         * False when the reply was lost and no later reply showed a version either way: the words are
         * shown all the same (they may be the account's only way back), and the old ones are kept.
         */
        public let certain: Bool
        /* Who the sign-in after the rotation signed in; nil when no session came of it, and the sign-in follows the words. */
        public let user: SessionUser?
        /* The password as it opened the account, which a long one typed may not be: the sign-in after the words uses it. */
        public let password: String
    }

    /*
     * Once the last request has gone out the new phrase is returned whatever happens next: the old one
     * may be dead already, and for someone whose only second step is the phrase, losing the new one is
     * losing the account. Only a refusal the server answered withholds it (`StepWords.notRotated`).
     * Whether the rotation was made is read as a reset's is (`proveReset`): the sign-in after it, with
     * `email`, carries this rotation's salts only if it was. That sign-in's step is answered with the new
     * phrase, which nobody has seen yet, so no one is sent to a step they would need those words for. When
     * nothing shows the rotation was made, the words are shown all the same, with "keep both until you
     * have signed in".
     */
    public static func rotateKeysKit(as asked: SharedKeychain.Session, email: String, password: String, twoStep: StepAnswer? = nil) async throws -> RotatedKeys {
        try await PasswordTurn.take()
        defer { PasswordTurn.shared.leaveSoon() }
        AppLock.shared.beginChange()
        defer { AppLock.shared.endChange() }
        // The password goes on under the new key as it opened the old one, so each try registers the one it proves.
        let opened = try await TypedPassword.open(password, in: asked) { password, request in
            let registration = try opaqueStartRegistration(password: password)
            let challenge = try await call("/api/auth/security/start", method: "POST", body: [
                "action": "master-key", "startLoginRequest": request, "registrationRequest": registration.request,
            ], as: asked)
            guard let loginResponse = challenge["loginResponse"] as? String else { throw AuthError.message("Unexpected reply from HushOS.") }
            return (loginResponse, (challenge, registration))
        }
        guard let opened else { throw AuthError.message("That isn’t your password.") }
        let (password, (challenge, registration), finish) = (opened.password, opened.challenge, opened.finish)
        guard let attemptToken = challenge["attemptToken"] as? String,
              let registrationResponse = challenge["registrationResponse"] as? String, let userId = challenge["userId"] as? String,
              let envelopeJson = challenge["envelope"] as? [String: Any], let recoveryJson = challenge["recovery"] as? [String: Any],
              let identityJson = challenge["identity"] as? [String: Any], let workspacesJson = challenge["workspaces"] as? [[String: Any]]
        else { throw AuthError.message("Unexpected reply from HushOS.") }
        let old = envelope(from: envelopeJson)
        let oldRoot = try accountUnlock(userId: userId, exportKey: finish.exportKey, envelope: old)
        let newRoot = try randomBytes(length: 32)
        let keyVersion = old.keyVersion + 1
        let registered = try opaqueFinishRegistration(password: password, state: registration.state, registrationResponse: registrationResponse)
        let sealed = try accountSeal(userId: userId, exportKey: registered.exportKey, accountKey: newRoot, keyVersion: keyVersion, credentialVersion: old.credentialVersion + 1)
        let oldRecovery = recoveryEnvelope(from: recoveryJson)
        let recovery = try recoveryCreate(userId: userId, accountKey: newRoot, recoveryVersion: oldRecovery.recoveryVersion + 1, keyVersion: keyVersion)
        // Each identity keeps its own key version: contacts' pins and the succession chain name it.
        let identity = try ownIdentityRewrap(userId: userId, oldRoot: oldRoot, newRoot: newRoot, envelope: identityEnvelope(from: identityJson))
        // The earlier identities and the settings key go to the new root too, or what they open dies with the old one.
        let history = try (challenge["identityHistory"] as? [[String: Any]] ?? []).map {
            try ownIdentityRewrap(userId: userId, oldRoot: oldRoot, newRoot: newRoot, envelope: identityEnvelope(from: $0))
        }
        let settingsKey = try (challenge["settingsKey"] as? [String: Any]).map {
            try settingsKeyRewrap(userId: userId, oldRoot: oldRoot, newRoot: newRoot, envelope: settingsKeyEnvelope(from: $0))
        }
        let workspaces = try rewrapGrants(workspacesJson, userId: userId, oldRoot: oldRoot, newRoot: newRoot, keyVersion: keyVersion)
        var body: [String: Any] = [
            "action": "master-key", "attemptToken": attemptToken, "finishLoginRequest": finish.request,
            "registrationRecord": registered.record,
            "envelope": [
                "envelopeVersion": sealed.envelopeVersion, "keyVersion": sealed.keyVersion, "credentialVersion": sealed.credentialVersion,
                "wrappingSalt": sealed.wrappingSalt, "wrappingNonce": sealed.wrappingNonce, "encryptedKey": sealed.encryptedKey,
            ],
            "recovery": json(recovery.envelope),
            "identity": json(identity),
            "identityHistory": history.map { json($0) },
            "workspaces": workspaces.map { json($0) },
        ]
        if let settingsKey { body["settingsKey"] = json(settingsKey) }
        if let twoStep { body["twoStep"] = try twoStep.json() }
        // Everything the caller needs is made before the request goes: nothing after it may throw but an answered refusal.
        let phrase = recovery.phrase
        let kit = json(recovery.envelope)
        let memory = try? deviceRemember(userId: userId, accountKey: newRoot, keyVersion: sealed.keyVersion, credentialVersion: sealed.credentialVersion, deviceKeyId: UUID().uuidString.lowercased())
        // Another account signed in on this phone while the challenge was out: nothing of this one's is changed any more.
        try SignInBy.change(asked).require()
        // From here the new phrase may be the account's only one: a reply that never arrives must not cost it.
        let sent = try finishSent(try? await request("/api/auth/security/finish", method: "POST", body: body, as: asked))
        let proved: Reset.Proved
        if case .refused = sent { proved = .unknown } else {
            proved = await Reset.prove {
                await proveReset(origin: asked.origin, email: email, password: password, phrase: phrase,
                                 envelopeSalt: sealed.wrappingSalt, recoverySalt: recovery.envelope.wrappingSalt, by: .change(asked), keepsSession: true)
            }
        }
        let owner = AccountOwner(userId: userId, origin: asked.origin)
        return try await rotated(owner: owner, email: email, phrase: phrase, recovery: kit, recoveryVersion: recovery.envelope.recoveryVersion, password: password, memory: memory,
                                 settled: Reset.settle(sent: sent, proved: proved)) { memory in
            // Never over what the phone remembers of an account signed in since, or after this one's wipe.
            try await AccountWipe.ifHere(asked) { try AppLock.shared.write(memory) }
        }
    }

    /*
     * What `security/finish` answered to a rotation. The step's own refusals and an ended session are thrown as
     * they always were (the server answered, and nothing changed): the form's step fields and the sign-in screen
     * word those. Any other 4xx in the server's words is an answered refusal too. Everything else, no reply at
     * all included, is unknown: the rotation may have been made.
     */
    static func finishSent(_ reply: SessionReply?) throws -> Reset.Sent {
        guard let reply else { return .unknown }
        if !(200 ..< 300).contains(reply.status) {
            let read = stepChangeReplyRead(status: UInt16(clamping: reply.status), body: reply.text)
            if case .refused(let refusal, let message) = read, StepError.named(refusal) {
                throw StepError.refused(refusal, message)
            }
            // An ended session only when it is the server's own 401: one from something in the way (a page, an empty
            // body) says nothing, and the rotation may have been made, so its words are kept (unknown, below).
            if reply.status == 401 {
                if case .lost = read {} else { throw AuthError.sessionEnded(session: reply.session.tag) }
            }
        }
        return Reset.sent(status: reply.status, body: reply.body) { ($0["success"] as AnyObject) === kCFBooleanTrue }
    }

    /*
     * What a rotation hands back once it is settled. What this phone remembers follows the server: written
     * only once the rotation is known to have been made (signed in, the sign-in has written it already, from
     * the envelope it was handed). Best effort: a keychain that refuses the write costs an unlock later, never
     * the new phrase, which is returned whatever `remember` does.
     */
    static func rotated(owner: AccountOwner, email: String, phrase: String, recovery: [String: Any], recoveryVersion: UInt64, password: String, memory: DeviceMemory?, settled: Reset.Settled,
                        remember: (DeviceMemory) async throws -> Void) async throws -> RotatedKeys {
        switch settled {
        case .refused(let said):
            throw AuthError.message(Reset.refusal(said, notMade: StepWords.notRotated))
        case .show(let user, let certain):
            if certain, user == nil, let memory { try? await remember(memory) }
            return RotatedKeys(owner: owner, email: email, phrase: phrase, recovery: recovery, recoveryVersion: recoveryVersion, certain: certain, user: user, password: password)
        }
    }
}
