import Foundation
import HushOSCore

/*
 * Two-step sign-in on the phone (docs/two-step-design.md 4 to 7): the step a sign-in stops at, the
 * step a security change carries, and Account's settings for it. Codes are checked on the server;
 * the core reads every reply (`signInReplyRead`, `stepChangeReplyRead`) and signs the recovery
 * phrase's answer, so the phrase never leaves the phone.
 */

/* A sign-in stopped at its second step: the step, and what the password opened, kept in memory until the answer brings the envelope. */
public struct PendingSignIn: Sendable {
    public let origin: String
    public let email: String
    public let challenge: StepChallenge
    let exportKey: Data
    /* When the step arrived, on the clock that runs since boot (sleep included) and that nobody can set. */
    let received: ContinuousClock.Instant
    /* Whether this sign-in's `login/start` said the server reads `twoStepMethods`: remembered once the session is stored. */
    let advertised: Bool?
    /* The device key this sign-in asks another device with (DeviceApproval.swift); nil when the step lists no other device, or no key could be had. */
    public let deviceKey: StepDeviceKey?

    public init(
        origin: String, email: String, challenge: StepChallenge, exportKey: Data, received: ContinuousClock.Instant = .now, advertised: Bool? = nil,
        deviceKey: StepDeviceKey? = nil
    ) {
        self.origin = origin
        self.email = email
        self.challenge = challenge
        self.exportKey = exportKey
        self.received = received
        self.advertised = advertised
        self.deviceKey = deviceKey
    }

    /* The server's five minutes and one more, as the web allows. */
    public static let life: Duration = .seconds(360)

    /*
     * How long until this is dropped unanswered, with what the password opened (zero or less: now).
     * Nothing can answer it by then, and nothing of a password's work stays in memory behind a screen
     * left open.
     *
     * Counted from when the step arrived, never against its own `expiresAt`: that is the server's
     * wall clock, and a phone whose date is set a few minutes fast would find every step over before
     * it was shown, and could never sign in.
     */
    public func dropIn(now: ContinuousClock.Instant = .now) -> Duration {
        Self.life - received.duration(to: now)
    }
}

/*
 * Recovery words a phone showed and checked with no session to tell the server so (a rotation's, or
 * a reset's whose sign-in didn't happen): whose they are, on which server, and which phrase. The
 * check is recorded at the next sign-in only when all three are that sign-in's: another account
 * signing in on the phone, or the same one on another server, confirms nothing.
 */
public struct CheckedWords: Sendable, Equatable {
    public let userId: String
    public let origin: String
    public let recoveryVersion: UInt64

    public init(userId: String, origin: String, recoveryVersion: UInt64) {
        self.userId = userId
        self.origin = origin
        self.recoveryVersion = recoveryVersion
    }

    /* The version to confirm for a sign-in as `userId` on `origin`, or nil when the words were someone else's. */
    public func confirms(userId: String, origin: String) -> UInt64? {
        AccountOwner(userId: self.userId, origin: self.origin) == AccountOwner(userId: userId, origin: origin) && recoveryVersion > 0 ? recoveryVersion : nil
    }
}

/*
 * This phone's own rotation, from the request that ends its session to the sign-in that follows.
 * The session's end is its own doing all the way through, so "You've been signed out" says nothing
 * meanwhile: the mute is raised before the request goes out (a 401 can arrive from another request
 * before the rotation's own answer does), dropped if the rotation fails, and held while the new
 * words are on screen and while the sign-in after them is out. A sign-in by any road ends it.
 */
public struct OwnChange: Sendable, Equatable {
    public private(set) var underWay = false
    public private(set) var wordsHeld = false
    public private(set) var signingIn = false
    public private(set) var checked: CheckedWords?

    public init() {}

    /* Whether an ended session says nothing for now. */
    public var mutesSessionEnd: Bool { underWay || wordsHeld || signingIn }

    /* The rotation's request is about to go. */
    public mutating func begin() { underWay = true }
    /* It failed, or the app signed straight back in: nothing is held. */
    public mutating func ended() { underWay = false }
    /* It went through and the new words are on screen, with the sign-in still to come. */
    public mutating func hold() { underWay = false; wordsHeld = true }
    /* Words shown with a session kept (the rotation could not be confirmed) were saved, or their sheet closed: nothing is held. */
    public mutating func released() { underWay = false; wordsHeld = false }
    /* The words were saved and checked: the sign-in that waited goes out. */
    public mutating func wordsChecked(_ words: CheckedWords?) { wordsHeld = false; signingIn = true; checked = words }
    /* That sign-in answered, whatever it said. */
    public mutating func settled() { signingIn = false }
    /*
     * Signed in, by this road or another: nothing is held, and the check is recorded if the words were this sign-in's.
     * `session`: the one it is recorded under, whoever the sign-in answered for: Files can have stored another since.
     */
    public mutating func signedIn(under session: SharedKeychain.Session) -> UInt64? {
        let version = checked?.confirms(userId: session.userId, origin: session.origin)
        self = OwnChange()
        return version
    }
}

/* A step's token and the answer to it, as `login/two-step` and a change's `twoStep` field take them. */
public struct StepAnswer: Sendable, Equatable {
    public let token: String
    public let proof: StepProof

    public init(token: String, proof: StepProof) {
        self.token = token
        self.proof = proof
    }

    /* The method this answers with: what a refusal about "this method" is about. */
    public var method: StepMethod {
        switch proof {
        case .totp: .totp
        case .backup: .backup
        case .phrase: .phrase
        case .webauthn: .webauthn
        case .device: .device
        }
    }

    /* The core writes the JSON, so both phones send the same bytes. */
    func json() throws -> [String: Any] {
        guard let object = try JSONSerialization.jsonObject(with: Data(stepAnswerJson(token: token, proof: proof).utf8)) as? [String: Any] else {
            throw AuthError.message(ErrorWords.generic)
        }
        return object
    }
}

/* What HushOS says itself about a step; everything else on these screens is the server's own sentence. */
public enum StepWords {
    /* The step's title when no way is left to answer it. */
    public static let oneMore = "One more step"
    /* The password's reply was not the server's answer: the person tries again from the password. */
    public static let lostSignIn = "We couldn’t tell whether you were signed in. Try again."
    /* The step's reply was not the server's answer: the same answer can be sent again, or the sign-in started over. */
    public static let lostStep = "We couldn’t tell whether you were signed in. Try again, with a new code if you used one."
    /* A new code is only for an answer that was one: another device, a key and the phrase have none to speak of. */
    static func lostAnswer(_ proof: StepProof) -> String {
        switch proof {
        case .totp, .backup: lostStep
        case .phrase, .webauthn, .device: lostSignIn
        }
    }
    /* A change's reply was not the server's answer: it may have gone through. The web's sentence, naming what is unknown. */
    public static func lost(whether what: String) -> String { "The answer didn’t arrive. Check whether \(what) before you try again." }
    public static let lostChange = lost(whether: "that went through")
    public static let lostSaved = lost(whether: "your change was saved")
    public static let lostDeleted = lost(whether: "your account was deleted")
    public static let lostSetup = lost(whether: "the setup was started")
    public static let lostAppAdded = lost(whether: "your authenticator app was added")
    /* Turning the step on always comes back with the codes: an answer without them is not the server's answer to that. */
    public static let lostTurnedOn = lost(whether: "two-step sign-in was turned on")
    public static let lostTurnedOff = lost(whether: "two-step sign-in was turned off")
    public static let lostNewCodes = lost(whether: "new backup codes were made")
    /* A sign-in with no step screen (the Files sheet). */
    public static let openApp = "This account has two-step sign-in. Sign in from HushOS."
    /* A step none of whose methods this build knows. */
    public static let cannotAnswer = "Update HushOS to sign in."
    /* The ways ran out after refusals (a paused app, a spent budget): updating would not help. */
    public static let noWayLeft = "No other way works from here right now. Try again later."
    /* A rotation whose reply was lost, and the session then said it had not happened. */
    public static let notRotated = "Your account key and recovery phrase weren’t changed. Try again."
    /* A rotation whose reply was lost, and nothing could say whether it happened: the words are shown, and the old ones kept. */
    public static let rotationUncertain = "We couldn’t confirm the change. Either these words or your old ones are your phrase now. Keep both."
    /* A phrase reset whose reply was lost, and the account still shows its old versions: nothing changed, and the new words are not handed over. */
    public static let notReset = "Your password and recovery phrase weren’t changed. Try again."
    /* A phrase reset whose reply was lost, and nothing could say whether it happened. */
    public static let resetUncertain = "We couldn’t confirm the change. If your new password works, these words are your phrase; if not, your old ones are. Keep both until you’ve signed in."
    /*
     * The panel that shows new words to someone the change did not sign in again here, in the web's
     * words (apps/web/src/components/account/new-phrase.tsx): its title, what it says after each change, the
     * line under the words, and its way on.
     */
    public static let newPhraseTitle = "Save your new recovery phrase"
    public static let newPhraseAfterReset = "Your password is changed, and your old phrase no longer resets it. Save these 24 words now, then destroy your old kit."
    public static let newPhraseAfterRotation = "Your old phrase no longer resets your password. Save these 24 words now, then destroy your old kit."
    public static let newPhraseOnce = "They’re shown only once."
    public static let newPhraseSaved = "I’ve saved these words"
    /* After a reset nothing confirmed: the password is not said to have changed. */
    public static let signInAfterUncertainReset = "Sign in with your new password. If it doesn’t work, your old one still does."
    /* After a reset whose sign-in didn't happen. */
    public static let signInAfterReset = "Your password was changed. Sign in with your new password."
    /* The removal of other devices, asked for while turning the step on, did not happen. */
    public static let othersNotRemoved = "We couldn’t check whether your other devices were removed. Look under Devices."
    /* A password exchange that waited a minute for its turn behind another: nothing was sent. The web's words for its own timeout. */
    public static let tookTooLong = "This took too long. Please try again."
    /* A change that waited its turn while this phone was signed out, and maybe into another account. */
    public static let signedOutMeanwhile = "HushOS was signed out meanwhile. Nothing was changed."
    /* A step that ended with nothing said. */
    public static let over = "This sign-in timed out. Enter your password again."
    /* The system's sheet was closed, or no key answered: nothing was sent, and the step is still there. */
    public static let keyUnused = "That didn’t work. Try again, or use another way."
    /* The same while adding one: the setup still stands. */
    public static let keyNotAdded = "Your passkey or security key wasn’t added. Try again."
    public static let lostKeyAdded = lost(whether: "your passkey or security key was added")
    /* Above a step's fields (docs/two-step-design.md 12): one line, and never why. */
    public static let updateForMore = "Update HushOS to use your passkey or another device."
    public static let usualWaySignIn = "Your usual way isn’t available for this sign-in."
    public static let usualWayChange = "Your usual way isn’t available for this change."
    /* Settings, on a server this build cannot use a key for (self-hosted, localhost). */
    public static let keysInBrowser = "Passkeys and security keys are added on the web."
    /*
     * Approve on another device (docs/two-step-design.md 12), on the device that asks: what it says
     * before a device opened its request, over the code once one has, while it waits, and when the
     * request ended without an approval. Never who ended it.
     */
    public static let askOpen = "Open HushOS on another device and choose Answer."
    /* Beside the QR code: the same, and the camera's way. */
    public static let askScan = "Choose Answer in HushOS on another device, or scan this with your phone."
    /* Turning the method on: the one device the person chose is asked, and the panel says which to pick up. */
    public static func askOpen(on device: String?) -> String { device.map { "Open HushOS on \($0) and choose Answer." } ?? askOpen }
    public static let askCode = "Code for your other device"
    /* Under the code, while the other device has it. */
    public static let askPending = "Waiting for approval"
    public static let askWaiting = "Waiting for your other device"
    public static let askAgain = "Ask again"
    public static let askRefused = "Your other device didn’t approve this."
    public static let askReplaced = "Another sign-in replaced this request."
    public static let askOver = "This request timed out."
    public static func ended(_ why: ApprovalEnded) -> String {
        switch why {
        case .replaced: askReplaced
        case .over: askOver
        case .refused: askRefused
        }
    }
    /* On the device that answers. */
    public static let approvalWaiting = "Another device is asking to confirm it’s you"
    public static let approvalAnswer = "Answer"
    public static let approvalCodeField = "Code on the other device"
    public static let approved = "Approved"
    /* Approve, while an approval that went out has not been answered: the same one goes again. */
    public static let tryAgain = "Try again"
    public static let denied = "Denied"
    public static let approvalMismatch = "The other device didn’t match its request, so nothing was approved."
    public static let approvalWrongCode = "That code didn’t match, so nothing was approved."
    /* A request that left this phone's list while it was being answered: the server's own words for one that is over. */
    public static let approvalOver = "This request is over."
    /* The server answered an open with another value than this phone made: it chose this phone's half of the code itself. */
    public static let approvalChanged = "The approval didn’t match, so nothing was approved. Ask again on the other device."
    /* The list says this phone opened the request, and this run of the app holds no value for it. */
    public static let approvalRestarted = "This request ended. Ask again on the other device."
    /* Under the sheet's title, when the asking device named this one to answer. */
    public static let approvalChosen = "The other device asked for this device to approve."
    /* Settings. */
    public static let deviceOn = "Approve on another device is on"
    public static let deviceOff = "Approve on another device is off"
    public static let lostDeviceOn = lost(whether: "approving on another device was turned on")
    /* Turning it on: the person says which of their devices is to approve. */
    public static let approverHeading = "Device that will approve"
    public static let chooseApprover = "Choose the device that will approve."
    /* Once that device approved: the code it drew and shows is typed on the phone turning the method on. One try for a request; whether it matched is the server's to say, in its words. */
    public static func codeOn(_ device: String) -> String { "Code on \(device)" }
    public static let turnOn = "Turn on"
    public static let add = "Add"
    /* The ways to turn the step on, above them. */
    public static let turnOnIntro = "After your password, HushOS asks for one more thing only you have."
    /* Above the backup codes as they are shown, the once. */
    public static let codesIntro = "Use one if you can’t confirm another way. Each works once, and they aren’t shown again."
    public static let newCodesIntro = "Each works once, and they aren’t shown again."
    /* On the device that approved such a request, under the code it then shows. */
    public static let done = "Done"
    public static func approveOn(_ device: String) -> String { "Approve on \(device)" }
}

/* A step that did not pass: the server's refusal in its own words, or a reply that was not the server's answer. */
public enum StepError: Error, LocalizedError, Sendable, Equatable {
    case refused(StepRefusal, String)
    case lost(String)

    public var errorDescription: String? {
        switch self {
        case .refused(_, let message), .lost(let message): return message
        }
    }

    /*
     * Whether a refused request is thrown as a `StepError`: when the server named one of the step's
     * codes. The address's own 429 (`busy`) and anything else it said stay the route's own error.
     */
    static func named(_ refusal: StepRefusal) -> Bool {
        switch refusal {
        case .wrong, .expired, .frozen, .limited, .unavailable, .required, .setupRequired, .updateRequired: true
        // Approving on another device: each is the step's own, whichever route said it.
        case .pending, .deviceUnavailable, .deviceBusy, .deviceLimited, .deviceChoice, .deviceMismatch, .deviceCode, .approvalOver, .approvalTaken, .approvalRefused: true
        // Removing a method that turned out to be the only one: the route's, but told apart, for the form to say what the change does now.
        case .lastMethod: true
        case .busy, .other: false
        }
    }
}

extension StepError: WordedError {}

/*
 * What the step screen does after an answer did not pass. Decided here, away from any view, so
 * every case is tested: a wrong answer asks again on the same step; a paused app, a spent budget
 * and a server that cannot check codes narrow what is offered; an ended step goes back to the
 * password with why; a lost reply offers the same answer again and never a stuck screen.
 */
public enum StepOutcome: Sendable, Equatable {
    /* Still answerable: the words, whether they are the field's own (a wrong answer), and what is offered now. */
    case again(message: String, field: Bool, methods: [StepMethod])
    /* Over: back to the password, with why. */
    case over(message: String)
    /* The reply was lost: say so, and offer to send the same answer again or start over. */
    case retry(message: String)

    /*
     * What is still offered after a refusal that takes something away (shared with `StepUp`):
     * - a paused app: everything but the app;
     * - a spent budget: the budget is one for the app's codes and the backup codes, so both go together, and
     *   what it does not cover stays, in the order it was offered: a passkey or security key, another device
     *   (which has budgets of its own, and a refusal of its own when they are spent) and the phrase;
     * - a method the server cannot check: only that one, the one that was `tried`. The app's secret and
     *   the backup codes can sit under different server keys, so one failing says nothing of the other;
     * - no other device to ask, one that is busy, or one asked too often today: only the other device.
     */
    public static func left(_ methods: [StepMethod], after refusal: StepRefusal, tried: StepMethod?) -> [StepMethod] {
        switch refusal {
        case .frozen: methods.filter { $0 != .totp }
        case .limited: methods.filter { $0 == .webauthn || $0 == .device || $0 == .phrase }
        case .unavailable: methods.filter { $0 != tried }
        case .deviceUnavailable, .deviceBusy, .deviceLimited: methods.filter { $0 != .device }
        default: methods
        }
    }

    /*
     * Whether another device's approval outlives the failure of the answer that carried it (the
     * web's `afterRefusal`). It does when the step never judged it:
     * - `step-pending`: the approval had not landed where the answer went;
     * - no reply came back, or one that was not the server's (a 5xx from something in the way is
     *   read as lost);
     * - the address's own 429: too many requests from here just now.
     * The same answer goes again for those. Dropping the approval there would send the person back
     * to their other device for a new one, and spend one of the day's ten requests on a hiccup.
     * A refusal the step itself gave ends it: that approval is not offered to the step again.
     */
    public static func keepsApproval(after error: Error) -> Bool {
        switch error {
        case StepError.refused(.pending, _), StepError.refused(.busy, _), StepError.lost(_): true
        case AuthError.message(let words): words == AuthError.unreachable
        default: ErrorWords.isCancellation(error)
        }
    }

    /* Nil for a cancellation: nothing failed, and nothing is said. `tried` is the method the refused answer used. */
    public static func after(_ error: Error, methods: [StepMethod], tried: StepMethod? = nil) -> StepOutcome? {
        guard let words = ErrorWords.say(error) else { return nil }
        switch error {
        case let unused as KeyUnused:
            // The key's sheet was closed, or no key answered: nothing was sent, and every way is still there.
            return .again(message: unused.message, field: true, methods: methods)
        case StepError.lost(let message):
            return .retry(message: message)
        case StepError.refused(let refusal, let message):
            switch refusal {
            case .wrong:
                return .again(message: message, field: true, methods: methods)
            case .frozen, .limited, .unavailable, .deviceUnavailable, .deviceBusy, .deviceLimited:
                // Nothing changed; what the refusal was about is withdrawn, and the rest stays offered.
                return .again(message: message, field: false, methods: left(methods, after: refusal, tried: tried))
            case .busy:
                // The address's own limit: nothing about the step was looked at, and nothing is taken away.
                return .again(message: message, field: false, methods: methods)
            case .pending:
                // The other device has not approved yet: nothing was counted, nothing failed, and nothing is said.
                return .again(message: "", field: false, methods: methods)
            case .deviceChoice, .deviceMismatch, .deviceCode, .approvalOver, .approvalTaken, .approvalRefused:
                // A request to another device ended, or (turning the method on) named no device to ask, or was confirmed
                // with a code that was not that device's. The step's token is as it was, and every way is still there.
                return .again(message: message, field: false, methods: methods)
            case .expired, .required, .setupRequired, .updateRequired, .lastMethod, .other:
                return .over(message: message.isEmpty ? StepWords.over : message)
            }
        case is CoreError:
            // A mistyped phrase, refused on this phone before anything was sent.
            return .again(message: words, field: true, methods: methods)
        default:
            // Nothing came back at all, or something failed here: the same answer can be sent again.
            return .again(message: words, field: false, methods: methods)
        }
    }
}

/*
 * What the set-up of an authenticator app does after its code did not pass. Only a wrong code is of no more use: the cells
 * are emptied and the next one is typed. An address asked to wait, or a server that cannot check codes now, never looked
 * at it: it stays, to be sent again, and why is the form's own error.
 */
public enum AppCodeOutcome: Sendable, Equatable {
    case wrong(String)
    case failed(String)
    /* The set-up ran out (ten minutes): back to the start, with why. */
    case over(String)

    /* Nil for a cancellation: nothing failed, and nothing is said. */
    public static func after(_ error: Error) -> AppCodeOutcome? {
        guard let words = ErrorWords.say(error) else { return nil }
        switch error {
        case is TwoStep.SetupTimedOut: return .over(words)
        case StepError.refused(.wrong, _): return .wrong(words)
        default: return .failed(words)
        }
    }
}

/* Where a step is asked: the words above its fields differ. */
public enum StepFlow: Sendable, Equatable {
    case signIn, change
}

/* What a step's screen offers and says above its fields, from the server's reply (docs/two-step-design.md 12). */
public enum StepOffer {
    /*
     * The ways to answer, in the server's order: the first is what the screen opens on. A passkey or
     * security key is one of them only with what a key is asked (`keyRequest`), on a phone that can
     * use one for this server (`passkeys`): never a button that could only fail. Another device is
     * one of them only on a phone with a device key to ask it with (`device`).
     */
    public static func methods(_ challenge: StepChallenge, passkeys: Bool, device: Bool = true) -> [StepMethod] {
        challenge.methods.filter { ($0 != .webauthn || (passkeys && challenge.keyRequest != nil)) && ($0 != .device || device) }
    }

    /*
     * The one line above the fields, or none. A way was left out though this phone named every kind
     * it knows: a newer HushOS has it. Otherwise, the account's usual way is not the first one here
     * (the server said so, or a key was listed that this phone cannot ask): it can't be used, and
     * the line never says why. One or the other, never both.
     */
    public static func note(_ challenge: StepChallenge, passkeys: Bool, device: Bool = true, flow: StepFlow) -> String {
        if challenge.withheld && passkeys { return StepWords.updateForMore }
        if challenge.defaultUnavailable || challenge.methods.first != methods(challenge, passkeys: passkeys, device: device).first {
            return flow == .signIn ? StepWords.usualWaySignIn : StepWords.usualWayChange
        }
        return ""
    }
}

/*
 * What a press on a step is about to send: an answer that is ready (a code, a backup code, the
 * phrase's signature), or a key still to be asked. A key is asked in `answer(key:)` and nowhere
 * else, so nothing that only shows the step can open the system's sheet.
 */
public enum StepSending: Sendable, Equatable {
    case ready(StepAnswer)
    case key(token: String, request: StepKeyRequest)

    /* The method this answers with: what a refusal about "this method" is about. */
    public var method: StepMethod {
        switch self {
        case .ready(let answer): answer.method
        case .key: .webauthn
        }
    }

    /*
     * The answer itself. For a key, `key` is asked here: when it throws (the sheet was closed, no key
     * answered), `KeyUnused` is thrown in its place and there is no answer to send. A cancelled
     * task stays a cancellation, and says nothing.
     */
    public func answer(key: KeyAsker) async throws -> StepAnswer {
        switch self {
        case .ready(let answer):
            return answer
        case .key(let token, let request):
            do {
                return StepAnswer(token: token, proof: .webauthn(assertion: try await key(request)))
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                throw KeyUnused.atStep
            }
        }
    }
}

/* A request another device approved, and the step token it was made for: it answers that token and no other. */
public struct ApprovedRequest: Sendable, Equatable {
    public let token: String
    public let requestId: String

    public init(token: String, requestId: String) {
        self.token = token
        self.requestId = requestId
    }
}

/* What a person has typed for a step: one field for each method, so switching loses nothing. A passkey or security key has no field. */
public struct StepDraft: Sendable, Equatable {
    public var method: StepMethod
    public var totp = ""
    public var backup = ""
    public var phrase = ""
    /* Nothing is typed for another device: this is the request it approved, once it has. */
    public var approved: ApprovedRequest?

    public init(methods: [StepMethod]) { method = methods.first ?? .totp }

    /* 0 to 9 only: `isNumber` also takes digits of other scripts, which no authenticator shows. */
    public static func digit(_ character: Character) -> Bool { character.isASCII && character.isNumber }

    /* The app's code out of what was typed or pasted ("123 456"): its first six digits. */
    public static func code(_ text: String) -> String { String(text.filter(digit).prefix(6)) }

    /* The method shown: the chosen one while it is still offered, else the first that is; nil when none is. */
    public func shown(among methods: [StepMethod]) -> StepMethod? { methods.contains(method) ? method : methods.first }

    /* Why the draft cannot be sent yet, in the field's own words; nil when it can. */
    public func problem(for method: StepMethod) -> String? {
        switch method {
        case .totp:
            let digits = totp.filter { !$0.isWhitespace }
            return digits.count == 6 && digits.allSatisfy(StepDraft.digit) ? nil : "Enter the 6-digit code from your authenticator app."
        case .backup:
            return backupCodeNormalize(typed: backup) != nil ? nil : "Enter one of your backup codes, 10 characters."
        case .phrase:
            // Read as the count beside the field reads it, and as the core does to sign it: a kit's numbers and commas are no words.
            let typed = TypedPhrase(phrase)
            if let wrong = typed.problem(typingAt: nil) { return wrong }
            let count = typed.words.count
            return count == Recovery.words ? nil : "Enter all 24 words of your recovery phrase. \(count) so far."
        case .webauthn:
            // Nothing is typed: the key is asked when the step is sent.
            return nil
        case .device:
            // Nothing is typed here either: there is an answer once the other device approved.
            return approved == nil ? StepWords.askWaiting : nil
        }
    }

    /* The answer to `challenge`. The phrase is signed here (the core) and only its signature goes; a mistyped one throws the core's words. */
    public func answer(to challenge: StepChallenge, method: StepMethod) throws -> StepAnswer {
        switch method {
        case .totp:
            return StepAnswer(token: challenge.token, proof: .totp(code: totp))
        case .backup:
            return StepAnswer(token: challenge.token, proof: .backup(code: backup))
        case .phrase:
            guard let signing = challenge.phrase else { throw AuthError.message(StepWords.cannotAnswer) }
            let signature = try twoStepPhraseSign(
                phrase: phrase, wrappingSalt: signing.wrappingSalt, userId: signing.userId, stepToken: challenge.token
            )
            return StepAnswer(token: challenge.token, proof: .phrase(signature: signature))
        case .webauthn:
            // A key's answer is made when it is sent (`sending`), never from what was typed.
            throw AuthError.message(StepWords.cannotAnswer)
        case .device:
            // Only the request approved for this very token: one made for an earlier step answers nothing.
            guard let approved, approved.token == challenge.token else { throw AuthError.message(StepWords.askWaiting) }
            return StepAnswer(token: challenge.token, proof: .device(requestId: approved.requestId))
        }
    }

    /* What a press sends for `method`: the typed answer, or the key to ask. Asks no key itself. */
    public func sending(to challenge: StepChallenge, method: StepMethod) throws -> StepSending {
        guard method == .webauthn else { return .ready(try answer(to: challenge, method: method)) }
        guard let request = challenge.keyRequest else { throw AuthError.message(StepWords.cannotAnswer) }
        return .key(token: challenge.token, request: request)
    }
}

/*
 * The step a sign-in stopped at, as its screen shows it: what is offered, what was typed, what the
 * last answer came to. Decided here, away from any view, so each rule is tested: it opens on the
 * server's first method, a key is asked only by sending what a press returned, and a key that did
 * not answer leaves everything as it was.
 */
public struct SignInStep: Sendable, Equatable {
    public let challenge: StepChallenge
    /* Whether this phone can use a passkey or security key for the server being signed in to. */
    public let passkeys: Bool
    /* Whether this phone has a device key to ask another device with. */
    public let device: Bool
    /* What the step offered when it arrived: none means this build cannot answer it at all. */
    private let offered: [StepMethod]
    public private(set) var methods: [StepMethod]
    public var draft: StepDraft {
        didSet {
            guard draft != oldValue else { return }
            fieldError = ""
            lost = nil
        }
    }
    /* The field's own complaint. */
    public private(set) var fieldError = ""
    /* The same beside a field that hides what is typed, as the Mac's does: no word of the phrase is in it. */
    public var hiddenFieldError: String {
        guard shown == .phrase, !fieldError.isEmpty else { return fieldError }
        return TypedPhrase(draft.phrase).problem(typingAt: nil, naming: false) ?? fieldError
    }
    /* What the server, or a lost reply, said: above the field. */
    public private(set) var notice = ""
    /* How many answers the field's own way was refused: its cells shake and take the cursor back. */
    public private(set) var refusals = 0
    /* The last reply was lost: the same answer goes again. Another device's approval that got no verdict is kept in the draft (`deviceApproved`). */
    public private(set) var lost: StepAnswer?

    public init(challenge: StepChallenge, passkeys: Bool, device: Bool = true) {
        self.challenge = challenge
        self.passkeys = passkeys
        self.device = device
        offered = StepOffer.methods(challenge, passkeys: passkeys, device: device)
        methods = offered
        draft = StepDraft(methods: offered)
    }

    /* The method on screen; nil when nothing can answer. */
    public var shown: StepMethod? { draft.shown(among: methods) }
    /* Behind Use another way, in the server's order. */
    public var others: [StepMethod] { methods.filter { $0 != shown } }
    public var note: String { StepOffer.note(challenge, passkeys: passkeys, device: device, flow: .signIn) }
    /* Whether another device approved a request for this step that the step has not refused since. */
    public var deviceApproved: Bool { draft.approved?.token == challenge.token }
    /*
     * An answer is held, and one press sends it again: a lost reply's, or another device's
     * approval whose answer the step never judged (`StepOutcome.keepsApproval`). The button reads
     * Try again, and the other device is not asked for another approval.
     */
    public var sendsAgain: Bool { lost != nil || (shown == .device && deviceApproved) }
    /* Why nothing can answer: nothing this build knows was offered (update), or the ways ran out after refusals (updating would not help). */
    public var nothingLeft: String { offered.isEmpty ? StepWords.cannotAnswer : StepWords.noWayLeft }

    /* The ways the list was opened over, one for each pick in it, the last one last. */
    private var through: [StepMethod] = []
    /* Those that can still be gone back to: a way that is no longer offered is passed over. */
    private var behind: [StepMethod] {
        var left = through.filter(methods.contains)
        while let last = left.last, last == shown { left.removeLast() }
        return left
    }

    /* Another way, picked in the list opened over the one on screen. */
    public mutating func choose(_ method: StepMethod) {
        guard methods.contains(method), let shown, method != shown else { return }
        through.append(shown)
        draft.method = method
    }

    /* The way on screen was picked in the list, whichever way it is: Back goes to that list. */
    public var picked: Bool { !behind.isEmpty }

    /* Back to the list, as it was: opened over the way before this one. Nothing is asked again by it. */
    public mutating func unpick() {
        var left = behind
        guard let before = left.popLast() else { return }
        through = left
        draft.method = before
    }

    /* The app's code as its field holds it now. True when its sixth digit just came: nothing but signing in hangs on it, so it sends itself. */
    public mutating func typed(code text: String) -> Bool {
        let code = StepDraft.code(text)
        guard code != draft.totp else { return false }
        draft.totp = code
        return code.count == 6
    }

    /*
     * The press that asks another device: what the last answer came to is no longer said, as after
     * any other press, and an approval of the request before it is no longer this step's answer.
     */
    public mutating func asking() {
        draft.approved = nil
        fieldError = ""
        notice = ""
        lost = nil
    }

    /*
     * Another device approved the request `answer` names: taken only for this step's own token,
     * as the answer goes out. It stays the step's answer until the step refuses it (`failed`), so
     * an answer that got no verdict is sent again and the other device is not asked twice.
     */
    public mutating func approved(_ answer: StepAnswer) {
        guard answer.token == challenge.token, case .device(let requestId) = answer.proof else { return }
        draft.approved = ApprovedRequest(token: answer.token, requestId: requestId)
    }

    /*
     * The press: what to send, or nil with the field saying why not. It asks no key: the caller
     * does, by sending what this returns (`StepSending.answer`).
     */
    public mutating func press() -> StepSending? {
        guard let method = shown else { return nil }
        if let lost { return .ready(lost) }
        if let problem = draft.problem(for: method) {
            fieldError = problem
            return nil
        }
        do {
            let sending = try draft.sending(to: challenge, method: method)
            fieldError = ""
            notice = ""
            return sending
        } catch {
            // A mistyped phrase, refused here before anything is sent.
            if case .again(let message, _, _)? = StepOutcome.after(error, methods: methods) { fieldError = message }
            return nil
        }
    }

    /*
     * What a failed press means. Returns the reason when the step is over (back to the password),
     * nil while it can still be answered. `answer` is what went out, if anything did: a lost reply
     * offers it again. Another device's approval is kept through a failure the step never judged,
     * and dropped by any refusal the step gave (`StepOutcome.keepsApproval`).
     */
    public mutating func failed(_ error: Error, tried: StepMethod, answer: StepAnswer?) -> String? {
        if tried == .device, !StepOutcome.keepsApproval(after: error) { draft.approved = nil }
        lost = nil
        switch StepOutcome.after(error, methods: methods, tried: tried) {
        case .again(let message, let field, let left)?:
            methods = left
            if field {
                // A wrong code is of no more use, and the next one is typed from the first cell. Only the one that was
                // sent: the Mac's field takes a newer one while the answer is on its way.
                if case .totp(draft.totp)? = answer?.proof { draft.totp = "" }
                fieldError = message
                refusals += 1
            } else {
                notice = message
            }
        case .retry(let message)?:
            notice = message
            lost = answer
        case .over(let message)?:
            return message
        case nil:
            break
        }
        return nil
    }
}

/*
 * One password re-check at a time on this phone. Each one is an OPAQUE exchange bound to the session,
 * then the change it authorises (a new password, a rotation, deleting the account, removing devices, a
 * change to the step). Turning the step on leaves one running behind the backup codes (the removal of
 * the other devices) while the person is free to start another: taken in turn, the second starts only
 * once the first has finished, under the session the first left, and neither sees the other half done.
 */
actor PasswordTurn {
    static let shared = PasswordTurn()
    private var busy = false
    private var waiting: [(id: UUID, resume: CheckedContinuation<Bool, Never>)] = []

    /* How long a change waits for its turn before it gives up, with nothing sent. */
    static let wait: Duration = .seconds(60)

    /* True with the turn taken. False when `within` ran out first: the caller has no turn, and its place in the line is gone. */
    @discardableResult
    func enter(within limit: Duration? = nil) async -> Bool {
        if !busy { busy = true; return true }
        let id = UUID()
        if let limit {
            Task { try? await Task.sleep(for: limit); self.expire(id) }
        }
        return await withCheckedContinuation { waiting.append((id, $0)) }
    }

    private func expire(_ id: UUID) {
        guard let at = waiting.firstIndex(where: { $0.id == id }) else { return }
        waiting.remove(at: at).resume.resume(returning: false)
    }

    /* Hands the turn to whoever has waited longest, or frees it. */
    func leave() {
        if waiting.isEmpty { busy = false } else { waiting.removeFirst().resume.resume(returning: true) }
    }

    /* For a `defer`, which cannot wait. */
    nonisolated func leaveSoon() { Task { await leave() } }

    /*
     * Takes the shared turn for a password exchange. Whoever was cancelled while waiting gives the
     * turn straight back and throws: a change nobody is waiting for any more is not made late.
     * Pair with `defer { PasswordTurn.shared.leaveSoon() }`.
     */
    static func take(
        _ turn: PasswordTurn = .shared, within limit: Duration = PasswordTurn.wait,
        session current: @Sendable () -> SharedKeychain.Session? = { Auth.currentSession }
    ) async throws {
        // The session the change is asked under, read before waiting: every change reads the stored session
        // when it sends, and one read after a wait could be another account's, signed in meanwhile.
        let asked = current()
        // The one ahead is taking a minute (a server that answers slowly, more than once): said, not sat through.
        guard await turn.enter(within: limit) else { throw AuthError.message(StepWords.tookTooLong) }
        if Task.isCancelled {
            await turn.leave()
            throw CancellationError()
        }
        // Signed out (and maybe into someone else's account) while this waited: nothing is changed for whoever is in now.
        if asked == nil || current() != asked {
            await turn.leave()
            throw AuthError.message(StepWords.signedOutMeanwhile)
        }
    }
}

/* What a change asks the step for: the server binds the token to the session and this purpose. */
public enum StepPurpose: String, Sendable {
    case password, masterKey = "master-key", recoveryKey = "recovery-key", delete, twoStep = "two-step"
}

/* Each way to answer the step, in the web's words (two-step-answer.tsx). */
extension StepMethod {
    /* The page's title while it is the way on screen. */
    public var title: String {
        switch self {
        case .webauthn: "Use your passkey"
        case .totp: "Enter your app’s code"
        case .device: "Approve on another device"
        case .backup: "Enter a backup code"
        case .phrase: "Enter your recovery phrase"
        }
    }

    /* Under the title. The request to another device has a panel that says what to do. */
    public var detail: String? {
        switch self {
        case .webauthn: "Your phone asks for your fingerprint, face or security key."
        case .totp: "It changes every 30 seconds."
        case .backup: "Each one works once."
        case .device, .phrase: nil
        }
    }

    /* Its name, and what it needs, in the list behind Use another way. */
    public var name: String {
        switch self {
        case .webauthn: "Passkey"
        case .totp: "Authenticator app"
        case .device: "Another device"
        case .backup: "Backup code"
        case .phrase: "Recovery phrase"
        }
    }

    public var needs: String {
        switch self {
        case .webauthn: "Your fingerprint, face or a security key"
        case .totp: "A six-digit code"
        case .device: "Approve it where you’re signed in"
        case .backup: "One you saved"
        case .phrase: "Your 24 words"
        }
    }
}

/* A kind of method an account can have: one of them is what the step asks for first. */
public enum StepKind: String, Sendable, Equatable {
    case webauthn, totp, device

    public var words: String {
        switch self {
        case .webauthn: "Passkey"
        case .totp: "Authenticator app"
        case .device: "Approve on another device"
        }
    }

    /* What it takes, under its name where the ways to turn the step on are offered. */
    public var needs: String {
        switch self {
        case .webauthn: "Your fingerprint, face or a security key"
        case .totp: "A six-digit code from your phone"
        case .device: "A phone or browser you’re signed in on"
        }
    }

    /* Said once this kind became the one asked for first. */
    public var nowFirst: String { "\(self == .device ? "Another device" : words) is now asked first" }
}

/*
 * GET /api/auth/two-step: whether the step is on, its methods (the app, and the passkeys and
 * security keys), which kind is asked for first, the codes left, and whether the app is paused for
 * new devices.
 */
public struct TwoStepStatus: Sendable, Equatable {
    public struct Method: Sendable, Equatable, Identifiable {
        public let id: String
        /* "totp", "webauthn" or "device". */
        public let kind: String
        public let name: String?
        public let createdAt: Date?
        public let lastUsedAt: Date?
        /* A passkey a password manager syncs. */
        public let synced: Bool

        public init(id: String, kind: String, name: String?, createdAt: Date?, lastUsedAt: Date?, synced: Bool = false) {
            self.id = id
            self.kind = kind
            self.name = name
            self.createdAt = createdAt
            self.lastUsedAt = lastUsedAt
            self.synced = synced
        }

        /* How a key is listed: the name it has, or the web's stand-in. */
        public var shownName: String { name.flatMap { $0.isEmpty ? nil : $0 } ?? "Security key" }

        /* The line under a method: where a passkey lives, when it was added and when it was last used. `day` words a date ("14 Nov"). */
        public func line(day: (Date) -> String) -> String {
            [synced ? "Saved in a password manager" : nil, createdAt.map { "Added \(day($0))" }, lastUsedAt.map { "Last used \(day(RoundedHour.latest($0)))" }]
                .compactMap { $0 }.joined(separator: " · ")
        }
    }

    /*
     * A device that could approve turning on Approve on another device: one of the account's own,
     * signed in and holding a device key. The person chooses one, and only it is asked.
     */
    public struct Approver: Sendable, Equatable, Identifiable {
        public let id: String
        /* "web", "ios" or "android"; nil for a device that never described itself. */
        public let kind: String?
        public let name: String?
        public let createdAt: Date?

        public init(id: String, kind: String?, name: String?, createdAt: Date?) {
            self.id = id
            self.kind = kind
            self.name = name
            self.createdAt = createdAt
        }

        /* The device as the person knows it: its name, or what an unnamed one is called. */
        public var shownName: String {
            let name = name?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return name.isEmpty ? "Unknown device" : name
        }

        /* The line under it: what it is, in the Devices list's words, and when it was added. `day` words a date ("14 Nov"). */
        public func line(day: (Date) -> String) -> String {
            [AccountDevice.kindWords(kind), createdAt.map { "Added \(day(RoundedHour.latest($0)))" }].compactMap { $0 }.joined(separator: " · ")
        }
    }

    public let on: Bool
    public let methods: [Method]
    public let backupCodesLeft: Int
    public let totpFrozen: Bool
    /* "webauthn", "totp" or "device": the kind the step asks for first; nil when the server names none. */
    public let defaultKind: String?
    /*
     * Whether this phone could turn on Approve on another device now: another of the account's
     * devices could approve it. Nil from a server that does not know the method, where its row is
     * not shown at all.
     */
    public let otherDevice: Bool?
    /* The devices that could approve turning it on, in the server's order. Empty from a server that lists none. */
    public let approvers: [Approver]

    /* The authenticator app, if one is confirmed: an account has at most one. */
    public var app: Method? { methods.first { $0.kind == "totp" } }
    /* The account's passkeys and security keys, as the server lists them. */
    public var keys: [Method] { methods.filter { $0.kind == "webauthn" } }
    /* Approve on another device, when it is on. */
    public var device: Method? { methods.first { $0.kind == "device" } }

    init?(_ json: [String: Any]) {
        guard let on = json["on"] as? Bool, let rows = json["methods"] as? [[String: Any]] else { return nil }
        self.on = on
        methods = rows.compactMap { row in
            guard let id = row["id"] as? String, let kind = row["kind"] as? String else { return nil }
            return Method(
                id: id, kind: kind, name: row["name"] as? String, createdAt: TwoStep.date(row["createdAt"]), lastUsedAt: TwoStep.date(row["lastUsedAt"]),
                synced: (row["synced"] as AnyObject) === kCFBooleanTrue
            )
        }
        backupCodesLeft = (json["backupCodesLeft"] as? NSNumber)?.intValue ?? 0
        totpFrozen = json["totpFrozen"] as? Bool ?? false
        defaultKind = json["defaultKind"] as? String
        // The JSON booleans themselves: a 1 is not a yes.
        let other = json["otherDevice"] as AnyObject
        otherDevice = other === kCFBooleanTrue ? true : other === kCFBooleanFalse ? false : nil
        // A row without an id names no device: nothing could be asked of it.
        approvers = (json["approvers"] as? [[String: Any]] ?? []).compactMap { row in
            guard let id = row["id"] as? String, !id.isEmpty else { return nil }
            return Approver(id: id, kind: row["kind"] as? String, name: row["name"] as? String, createdAt: TwoStep.date(row["createdAt"]))
        }
    }

    /* The kinds of method the account has now. */
    private var kinds: Int { (keys.isEmpty ? 0 : 1) + (app == nil ? 0 : 1) + (device == nil ? 0 : 1) }

    /* Ask first is offered only while the account has more than one kind: with one, there is nothing to choose. */
    public var choosing: Bool { on && kinds > 1 }

    /* Whether Approve on another device has a row here: where the server knows the method. */
    public var showsDevice: Bool { device != nil || otherDevice != nil }
    /* Why Approve on another device can't be turned on: no other device could, or this one has no key to ask with. The server doesn’t say which, so nobody is sent to sign in somewhere for nothing. */
    public var deviceNote: String? { device == nil && otherDevice == false ? "No other device can approve yet" : nil }
    /* Turn on is offered only while there is a device to choose to approve it, on a phone with a device key of its own to ask with. */
    public func canTurnOnDevice(ownKey: Bool) -> Bool { device == nil && otherDevice == true && !approvers.isEmpty && ownKey }
    /* Whether `kind` is what the step asks for first: the one the server names, or the only one there is. */
    public func asksFirst(_ kind: StepKind) -> Bool { on && has(kind) && (kinds == 1 || defaultKind == kind.rawValue) }
    /* What a kind's row says it is now. */
    public func value(_ kind: StepKind) -> String {
        if kind == .totp && has(kind) && totpFrozen { return "Paused" }
        if asksFirst(kind) { return "Asked first" }
        if kind == .device { return has(kind) ? "On" : "Off" }
        return has(kind) ? "Added" : "Not added"
    }
    /* Whether the account has a method of `kind`. */
    public func has(_ kind: StepKind) -> Bool {
        switch kind {
        case .webauthn: !keys.isEmpty
        case .totp: app != nil
        case .device: device != nil
        }
    }
    /* Whether Ask first can be turned on for `kind`: a kind the account has, and is not asked for first already. */
    public func canAskFirst(_ kind: StepKind) -> Bool { choosing && has(kind) && defaultKind != kind.rawValue }

    /* The last method is not removed: turning it off is turning the step off. */
    public var removesLast: Bool { methods.count == 1 }

    /* Add is offered only where this phone can make a key for this server, and below the limit. */
    public func canAddKey(passkeys: Bool) -> Bool { passkeys && keys.count < Passkeys.limit }

    /*
     * What the key list says beneath itself: only why Add is not there, while that is so (ten keys,
     * or a server this phone cannot make a key for). The cautions about keys are on /security, not here.
     */
    public func keyNotes(passkeys: Bool) -> [String] {
        [
            keys.count >= Passkeys.limit ? "10, the most an account can have." : nil,
            passkeys ? nil : StepWords.keysInBrowser,
        ]
        .compactMap { $0 }
    }

    /* "7 left", or "None left". */
    public var codesLeft: String { backupCodesLeft == 0 ? "None left" : "\(backupCodesLeft) left" }
    /* Two or fewer: the count is shown as a warning, in the same words, so it is time for a new set without a sentence saying so. */
    public var codesLow: Bool { backupCodesLeft <= 2 }
}

/* POST /api/auth/two-step/totp: the pending app's key, shown once, and its `otpauth://` address. */
public struct TotpEnrolment: Sendable, Equatable {
    public let id: String
    public let secret: String
    public let uri: String

    /* The key in groups of four, as authenticator apps show it for typing. */
    public var grouped: String {
        stride(from: 0, to: secret.count, by: 4).map { start -> String in
            let from = secret.index(secret.startIndex, offsetBy: start)
            return String(secret[from ..< (secret.index(from, offsetBy: 4, limitedBy: secret.endIndex) ?? secret.endIndex)])
        }
        .joined(separator: " ")
    }

    /* The address an authenticator app opens, only when it is one: nothing else the server sent is ever opened. */
    public var link: URL? { uri.hasPrefix("otpauth://totp/") ? URL(string: uri) : nil }
}

/*
 * The offer made whenever the step is being turned on: the other devices never passed it. The list of
 * devices only words it: how many, no number when it could not be read, and no box when it was read and
 * shows none. What is removed is the server's to say, and it is asked all the same: a device may have
 * signed in since the list was read.
 */
public struct OthersOffer: Sendable, Equatable {
    /* How many other devices are signed in, less the one that approves; nil until the list answers, or when it doesn't. */
    public let others: Int?
    /* Approve on another device: the device that approves stays signed in, because it is the method. */
    public let keepsApprover: Bool

    /* `listed`: every other device. One that could approve is always among them, whichever is chosen. */
    public init(listed: Int?, keepsApprover: Bool = false) {
        others = listed.map { max(0, keepsApprover ? $0 - 1 : $0) }
        self.keepsApprover = keepsApprover
    }

    public var shown: Bool { others != 0 }
    public var title: String {
        guard let others, others > 1 else { return others == 1 ? "Remove my other device" : "Remove my other devices" }
        return "Remove my \(others) other devices"
    }
    public var note: String {
        (others == 1 ? "It signs in once more, with the new step." : "They sign in once more, with the new step.") + (keepsApprover ? " The one that approves stays signed in." : "")
    }
}

/* One line of Recent security activity (docs/two-step-design.md 7): a kind of event, of method and of device; never a name or an address. */
public struct SecurityEvent: Sendable, Equatable, Identifiable {
    public let id: String
    public let kind: String
    public let method: String?
    public let deviceKind: String?
    public let createdAt: Date?

    init?(_ json: [String: Any]) {
        guard let id = json["id"] as? String, let kind = json["kind"] as? String else { return nil }
        self.id = id
        self.kind = kind
        method = json["method"] as? String
        deviceKind = json["deviceKind"] as? String
        createdAt = TwoStep.date(json["createdAt"])
    }

    public init(id: String, kind: String, method: String?, deviceKind: String?, createdAt: Date?) {
        self.id = id
        self.kind = kind
        self.method = method
        self.deviceKind = deviceKind
        self.createdAt = createdAt
    }

    /* What happened, in the web's words; a kind this build does not know is still listed. */
    public var words: String {
        let with: String? = switch method {
        case "totp": "an authenticator code"
        case "backup": "a backup code"
        case "phrase": "your recovery phrase"
        case "webauthn": "a passkey or security key"
        case "device": "another device"
        default: nil
        }
        switch kind {
        case "sign-in": return with.map { "Signed in with your password and \($0)" } ?? "Signed in"
        case "step-failed": return with.map { "Wrong answer to the second step, with \($0)" } ?? "Wrong answer to the second step"
        case "totp-frozen": return "Authenticator app paused after many wrong answers"
        case "backup-code-used": return "Backup code used"
        case "phrase-used": return "Recovery phrase used for the second step"
        case "two-step-on": return "Two-step sign-in turned on"
        case "two-step-off": return "Two-step sign-in turned off"
        // Said by the kind of method. An app is "added", never "replaced": beside a key it can be either.
        case "method-added":
            if method == "device" { return "Approve on another device turned on" }
            return method == "webauthn" ? "Passkey or security key added" : method == "totp" ? "Authenticator app added" : "Second-step method added"
        case "method-removed":
            if method == "device" { return "Approve on another device turned off" }
            return method == "webauthn" ? "Passkey or security key removed" : method == "totp" ? "Authenticator app removed" : "Second-step method removed"
        case "default-changed":
            if method == "device" { return "Default changed to another device" }
            return method == "webauthn" ? "Default changed to passkey or security key" : method == "totp" ? "Default changed to authenticator app" : "Default changed"
        case "key-counter": return "A security key was refused: it may have been copied"
        case "backup-codes-made": return "New backup codes made"
        default: return "Security change"
        }
    }

    /* "Browser", "iPhone or iPad", "Android"; nil when the server names no kind. */
    public var device: String? {
        switch deviceKind {
        case "web": "Browser"
        case "ios": "iPhone or iPad"
        case "android": "Android"
        default: nil
        }
    }
}

public enum TwoStep {
    static func date(_ value: Any?) -> Date? {
        guard let text = value as? String else { return nil }
        return (try? Date(text, strategy: .iso8601.year().month().day().time(includingFractionalSeconds: true).timeZone(separator: .omitted)))
            ?? (try? Date(text, strategy: .iso8601))
    }

    /*
     * The settings' address. `?methods=` names the kinds this build can list beyond the app, on every
     * server (an older one ignores it): a key added in a browser is shown, renamed and removed here
     * even where this phone cannot use one.
     */
    static var statusPath: String { "/api/auth/two-step?methods=" + stepMethodsShown().joined(separator: ",") }

    /* The account's two-step settings; nil on a server that has two-step off (501), where Account shows nothing of it. */
    public static func status(as owner: SharedKeychain.Session? = nil) async throws -> TwoStepStatus? {
        // Whether this phone can ask another device is read beside it.
        try await DeviceRegistrations.shared.reading(as: owner) { session in
            let reply = try await Auth.request(statusPath, as: session)
            if reply.status == 501 { return nil }
            if reply.status == 401 { throw AuthError.sessionEnded(session: reply.session.tag) }
            guard reply.status == 200, let status = TwoStepStatus(reply.body) else {
                throw AuthError.message(reply.status == 200 ? "Two-step sign-in couldn’t be loaded." : reply.body["message"] as? String ?? "Two-step sign-in couldn’t be loaded.")
            }
            return status
        }
    }

    /* The last 90 days, newest first. */
    public static func securityEvents() async throws -> [SecurityEvent] {
        let reply = try await Auth.call("/api/auth/security-events")
        return (reply["events"] as? [[String: Any]] ?? []).compactMap(SecurityEvent.init)
    }

    /*
     * A step for a change this session makes. Nil when the account has no step (409): the change
     * goes without one. An account that has the step is asked for it on every server, an older
     * self-hosted one that answers 501 to setting the step up (its TWO_STEP_ENABLED off) included.
     */
    public static func challenge(
        _ purpose: StepPurpose, adverts: StepAdverts = .stored, linkHost: String? = Passkeys.linkHost, device: Bool? = nil
    ) async throws -> StepChallenge? {
        // The session is read once: what this phone names, and what it remembers, are for that session's server.
        guard let session = Auth.currentSession else { throw AuthError.message("Sign in first.") }
        await DeviceRegistrations.shared.settled(session)
        // Another device is named only by a phone that holds this account's device key: it asks with that key.
        let device = device ?? (DeviceApprovals.ownKey(for: session) != nil)
        // The methods are named to a server that said it reads them, and to one never heard either way (a session
        // from before this build). One that refuses the field is asked again without, and remembered.
        let sent = try await StepMethodsField.send(
            advert: adverts.state(for: session.origin), named: stepMethodsNamed(passkeys: passkeysUsable(serverOrigin: session.origin, linkHost: linkHost), device: device),
            body: ["purpose": purpose.rawValue], status: \.status
        ) { body in
            try await Auth.request("/api/auth/two-step/challenge", method: "POST", body: body, as: session)
        }
        if sent.unread { adverts.remember(false, for: session.origin) }
        let reply = sent.reply
        if reply.status == 401 { throw AuthError.sessionEnded(session: reply.session.tag) }
        if reply.status == 409 { return nil }
        switch stepChallengeReplyRead(status: UInt16(clamping: reply.status), body: reply.text) {
        case .step(let challenge): return challenge
        case .refused(let refusal, let message): throw StepError.refused(refusal, message)
        case .done, .lost: throw StepError.lost(StepWords.lostChange)
        }
    }

    /* Changing the step proves the password again: an OPAQUE exchange bound to this session (`two-step/reauth`). */
    static func change(_ password: String, _ twoStep: StepAnswer?) async throws -> (body: [String: Any], session: SharedKeychain.Session) {
        var (body, session) = try await TypedPassword.proof(password, from: "/api/auth/two-step/reauth", wrong: "That password isn’t right. Check it and try again.")
        if let twoStep { body["twoStep"] = try twoStep.json() }
        return (body, session)
    }

    /*
     * That the person could sign in again, before App lock is turned on: the password and, with it on, the step, and that what a sign-in
     * brings opens to the account key of `pair`, which the lock is to seal. One that doesn't would leave this phone with the last key
     * that works. A server from before it says so. Whose it was proved for.
     */
    public static func proveSignIn(password: String, twoStep: StepAnswer?) async throws -> AccountOwner {
        try await proveSignIn(password: password, twoStep: twoStep, as: Auth.session(), pair: AppLock.shared.device())
    }

    static func proveSignIn(password: String, twoStep: StepAnswer?, as asked: SharedKeychain.Session, pair: DeviceMemory?) async throws -> AccountOwner {
        try await PasswordTurn.take()
        defer { PasswordTurn.shared.leaveSoon() }
        var (body, exportKey) = try await TypedPassword.proven(password, from: "/api/auth/two-step/reauth", as: asked, wrong: "That password isn’t right. Check it and try again.")
        if let twoStep { body["twoStep"] = try twoStep.json() }
        let reply = try await Auth.request("/api/auth/two-step/check", method: "POST", body: body, as: asked)
        guard reply.status != 404 else { throw AuthError.message("This server needs an update first.") }
        if let refusal = Auth.refusal(reply, whole: false, lost: "") { throw refusal }
        guard let json = reply.body["envelope"] as? [String: Any] else { throw StepError.lost(StepWords.lostChange) }
        let envelope = Auth.envelope(json)
        guard let pair, var brought = try? accountUnlock(userId: asked.userId, exportKey: exportKey, envelope: envelope),
              var held = try? deviceRestore(bundle: pair.bundle, deviceKey: pair.deviceKey) else { throw AuthError.message(notTheKey) }
        defer { brought.wipe(); held.wipe() }
        guard brought == held else { throw AuthError.message(notTheKey) }
        return AccountOwner(asked)
    }
    static let notTheKey = "We couldn’t confirm that your password opens your files, so App lock stays off."

    /* A pending authenticator app, good for ten minutes: the key to type and the address to open. `twoStep` once the step is on (replacing the app). */
    public static func startAuthenticator(password: String, twoStep: StepAnswer? = nil) async throws -> TotpEnrolment {
        try await PasswordTurn.take()
        defer { PasswordTurn.shared.leaveSoon() }
        let (body, asked) = try await change(password, twoStep)
        let reply = try await Auth.call("/api/auth/two-step/totp", method: "POST", body: body, as: asked, whole: true, lost: StepWords.lostSetup)
        guard let app = enrolment(reply) else { throw StepError.lost(StepWords.lostSetup) }
        return app
    }

    /*
     * The readers below take a 200's body and give the server's own answer, or nil: the web's
     * `readEnrolment`, `readRemoved` and `readBackupCodes` (packages/auth/src/login-reply.ts). A body
     * that is merely an object (a proxy's `{ "error": … }`) is none of them, and its change is not
     * reported as made.
     */

    /* A pending app: its id, its key and its address, each there. */
    static func enrolment(_ body: [String: Any]) -> TotpEnrolment? {
        guard let id = body["id"] as? String, let secret = body["secret"] as? String, let uri = body["uri"] as? String, !id.isEmpty, !secret.isEmpty, !uri.isEmpty else { return nil }
        return TotpEnrolment(id: id, secret: secret, uri: uri)
    }

    /* A removed method: `removed` true, and whether the step is still on. */
    static func removed(_ body: [String: Any]) -> Bool? {
        guard (body["removed"] as AnyObject) === kCFBooleanTrue, let on = body["on"], (on as AnyObject) === kCFBooleanTrue || (on as AnyObject) === kCFBooleanFalse else { return nil }
        return (on as AnyObject) === kCFBooleanTrue
    }

    /* A new set of codes: a list that is not empty, of text that is not empty. */
    static func codes(_ body: [String: Any]) -> [String]? {
        guard let codes = body["codes"] as? [String], !codes.isEmpty, codes.allSatisfy({ !$0.isEmpty }) else { return nil }
        return codes
    }

    /* Thrown when the pending app ran out (ten minutes): the setup starts again. */
    public struct SetupTimedOut: Error, WordedError, Equatable {
        public let message: String
        public var errorDescription: String? { message }
    }

    /* What confirming the pending app did: it turned the step on (the ten backup codes, shown once), or it replaced the app. */
    public enum Confirmed: Sendable, Equatable {
        case turnedOn([String])
        case replaced
    }

    /*
     * The server's answer to a confirmation, exactly: `{ "backupCodes": [...] }` when it turned the
     * step on, `{ "replaced": true }` when it replaced the app. Anything else is not one: an empty
     * object, an object with other keys (a proxy's `{ "error": … }` with a 200), codes that are not
     * text. Read as "replaced", such a reply would tell someone their new app is on when nothing says so.
     */
    static func confirmed(_ body: [String: Any]) -> Confirmed? {
        guard body.count == 1, let (key, value) = body.first.map({ ($0.key, $0.value) }) else { return nil }
        switch key {
        case "backupCodes":
            guard let codes = value as? [String], !codes.isEmpty, codes.allSatisfy({ !$0.isEmpty }) else { return nil }
            return .turnedOn(codes)
        case "replaced":
            // The JSON `true` itself, not a 1 that bridges to it.
            return (value as AnyObject) === kCFBooleanTrue ? .replaced : nil
        default:
            return nil
        }
    }

    /* Confirms the pending app with a code from it. A reply that is neither of the server's two answers is lost: the app may have been added. */
    public static func confirmAuthenticator(id: String, code: String) async throws -> Confirmed {
        let reply = try await Auth.request("/api/auth/two-step/totp/\(id)/confirm", method: "POST", body: ["code": code.filter { !$0.isWhitespace }])
        switch stepChangeReplyRead(status: UInt16(clamping: reply.status), body: reply.text) {
        case .done:
            guard let confirmed = confirmed(reply.body) else { throw StepError.lost(StepWords.lostAppAdded) }
            return confirmed
        case .refused(let refusal, let message):
            if reply.status == 401 { throw AuthError.sessionEnded(session: reply.session.tag) }
            if reply.status == 404 { throw SetupTimedOut(message: message) }
            throw StepError.refused(refusal, message)
        case .step, .lost:
            throw StepError.lost(StepWords.lostAppAdded)
        }
    }

    /*
     * Removes a method: the password and the step. Returns whether the step is still on; removing the
     * last turns it off and deletes the codes. `stepStays`: the person was told that the step stays on
     * without this method. The server refuses (`last-method`) when it would not, and nothing is
     * removed; one from before it drops the field.
     */
    @discardableResult
    public static func removeMethod(_ id: String, password: String, twoStep: StepAnswer?, stepStays: Bool) async throws -> Bool {
        try await PasswordTurn.take()
        defer { PasswordTurn.shared.leaveSoon() }
        var (body, asked) = try await change(password, twoStep)
        if stepStays { body["stepStays"] = true }
        let reply = try await Auth.call("/api/auth/two-step/methods/\(id)", method: "DELETE", body: body, as: asked, whole: true, lost: StepWords.lostTurnedOff)
        guard let on = removed(reply) else { throw StepError.lost(StepWords.lostTurnedOff) }
        return on
    }

    /*
     * Starts adding a passkey or security key: the password again and, once the step is on, the
     * step. Answers what the key is then asked, with the registration token its answer goes back with.
     */
    public static func startKey(password: String, twoStep: StepAnswer? = nil) async throws -> KeyCreation {
        try await PasswordTurn.take()
        defer { PasswordTurn.shared.leaveSoon() }
        let (body, asked) = try await change(password, twoStep)
        let reply = try await Auth.request("/api/auth/two-step/keys/options", method: "POST", body: body, as: asked)
        switch keyOptionsReplyRead(status: UInt16(clamping: reply.status), body: reply.text) {
        case .options(let creation): return creation
        case .refused, .lost: throw Auth.refusal(reply, whole: true, lost: StepWords.lostSetup) ?? StepError.lost(StepWords.lostSetup)
        }
    }

    /*
     * Thrown when the server refused a new key (ten already, this one already added, an answer that
     * did not verify, a setup that timed out): a registration is good for one answer, so the setup
     * starts again from the password, with the server's words.
     */
    public struct KeyRefused: Error, WordedError, Equatable {
        public let message: String
        public var errorDescription: String? { message }
    }

    /*
     * Sends a new key's answer, with a name for it when the person gave one. Only the server's own
     * answer says it was added: a reply that is not one, or none at all once the request has gone, is
     * lost, and the settings are read again before anything is said either way.
     */
    public static func addKey(_ creation: KeyCreation, name: String?, registration: KeyRegistration) async throws -> KeyAdded {
        let json = keyRegistrationJson(registrationToken: creation.registrationToken, name: name, registration: registration)
        guard let body = try JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any] else { throw AuthError.message(ErrorWords.generic) }
        let reply: Auth.SessionReply
        do {
            reply = try await Auth.request("/api/auth/two-step/keys", method: "POST", body: body)
        } catch AuthError.message(AuthError.unreachable) {
            throw StepError.lost(StepWords.lostKeyAdded)
        }
        switch keyAddedReplyRead(status: UInt16(clamping: reply.status), body: reply.text) {
        case .added(let key):
            return key
        case .refused(_, let message):
            if reply.status == 401 { throw AuthError.sessionEnded(session: reply.session.tag) }
            throw KeyRefused(message: message)
        case .lost:
            throw StepError.lost(StepWords.lostKeyAdded)
        }
    }

    /* Why a key's name cannot be saved, in the field's own words; nil when it can. Counted as the web counts it. */
    public static func nameProblem(_ name: String, required: Bool) -> String? {
        let label = name.trimmingCharacters(in: .whitespacesAndNewlines)
        if label.isEmpty { return required ? "Enter a name." : nil }
        return label.unicodeScalars.count > 40 ? "Use no more than 40 characters." : nil
    }

    /* Renames a key: any session may, with no password. The server validates the name, and its words are shown. */
    public static func renameMethod(_ id: String, name: String) async throws {
        let reply = try await Auth.call(
            "/api/auth/two-step/methods/\(id)", method: "PUT", body: ["name": name.trimmingCharacters(in: .whitespacesAndNewlines)], whole: true, lost: StepWords.lostSaved
        )
        guard reply["method"] is [String: Any] else { throw StepError.lost(StepWords.lostSaved) }
    }

    /*
     * Which kind the step asks for first: it changes only an order, so no password and no step. A
     * session that never passed the step (403) and an account without that kind (404) are refused in
     * the server's words. Returns the default as the server now has it.
     */
    @discardableResult
    public static func makeDefault(_ kind: StepKind) async throws -> String? {
        let reply = try await Auth.request("/api/auth/two-step/default", method: "PUT", body: ["kind": kind.rawValue])
        guard reply.status == 200 else { throw Auth.refusal(reply, whole: true, lost: StepWords.lostSaved) ?? StepError.lost(StepWords.lostSaved) }
        // The server's own answer names the default; anything else says nothing either way.
        guard stepChangeReplyRead(status: 200, body: reply.text) == .done, let moved = reply.body["defaultKind"], moved is String || moved is NSNull else {
            throw StepError.lost(StepWords.lostSaved)
        }
        return moved as? String
    }

    /* What removing `method` is asked as, and says when done: the last one turns the step off. */
    public static func removedWords(kind: String, on: Bool) -> String {
        if !on { return "Two-step sign-in is off." }
        if kind == "device" { return StepWords.deviceOff }
        return kind == "webauthn" ? "Passkey or security key removed." : "Authenticator app removed."
    }

    /* A new set of ten backup codes, which replaces the old one, shown once. */
    public static func newBackupCodes(password: String, twoStep: StepAnswer?) async throws -> [String] {
        try await PasswordTurn.take()
        defer { PasswordTurn.shared.leaveSoon() }
        let (body, asked) = try await change(password, twoStep)
        let reply = try await Auth.call("/api/auth/two-step/backup-codes", method: "POST", body: body, as: asked, whole: true, lost: StepWords.lostNewCodes)
        guard let made = codes(reply) else { throw StepError.lost(StepWords.lostNewCodes) }
        return made
    }

    /* The codes as a note to keep: what the web's download writes. */
    public static func codesNote(_ codes: [String], email: String, made: Date = Date()) -> String {
        let day = made.formatted(Date.FormatStyle(date: .long, time: .omitted).locale(Locale(identifier: "en_GB")))
        return (["HushOS backup codes", "Account: \(email)", "Made: \(day)", "", "Each code works once, instead of your authenticator app.", ""] + codes + [""])
            .joined(separator: "\n")
    }
}

/*
 * The second step before a change this session makes (a new password, a rotation, deleting the
 * account, a change to the step itself), as the web's `useStepUp`: whether one must be answered,
 * what was typed, and what a refusal means for the form. The views hold one and show its fields.
 */
public struct StepUp: Sendable, Equatable {
    public let purpose: StepPurpose
    public private(set) var challenge: StepChallenge?
    /* Whether this phone can use a passkey or security key for the server it is signed in to. */
    public private(set) var passkeys = false
    /* Whether this phone holds the account's device key, to ask another device with. */
    public private(set) var device = true
    public private(set) var methods: [StepMethod] = []
    public var draft = StepDraft(methods: [])
    /* What the server said about the last answer. */
    public private(set) var error = ""
    /* Set once the person has tried to send it: the field's own complaint shows from then. */
    public private(set) var tried = false
    /* How many codes were refused: the cells shake and take the cursor back. */
    public private(set) var refusals = 0

    public init(purpose: StepPurpose) { self.purpose = purpose }

    /* Whether the form shows the step's fields. */
    public var asked: Bool { challenge != nil }
    public var shown: StepMethod? { draft.shown(among: methods) }
    /* Behind Use another way, in the server's order. */
    public var others: [StepMethod] { methods.filter { $0 != shown } }
    /* The one line above the fields, or none. */
    public var note: String { challenge.map { StepOffer.note($0, passkeys: passkeys, device: device, flow: .change) } ?? "" }
    /* Whether another device approved a request for the step as it stands now. */
    public var deviceApproved: Bool { challenge != nil && draft.approved?.token == challenge?.token }
    /* What to show under the field: the field's own complaint once tried, else the server's words. */
    public var problem: String {
        if tried, let method = shown, let problem = draft.problem(for: method) { return problem }
        return error
    }

    public mutating func typed() {
        error = ""
        // Its complaint is about whole words, and the one being typed isn't yet (`TypedPhrase.problem(typingAt:)`).
        if shown == .phrase { tried = false }
    }

    public mutating func choose(_ method: StepMethod) {
        guard methods.contains(method) else { return }
        draft.method = method
        typed()
    }

    /* `spent`: the last one was taken, and a code from an app counts as wrong a second time. */
    public mutating func take(_ next: StepChallenge?, keep: Bool = false, spent: Bool = false, passkeys: Bool = false, device: Bool = true) {
        challenge = next
        self.passkeys = passkeys
        self.device = device
        methods = next.map { StepOffer.methods($0, passkeys: passkeys, device: device) } ?? []
        tried = false
        if !keep || next == nil { draft = StepDraft(methods: methods) }
        if spent { draft.totp = "" }
        // What was typed is kept for the new step; an approval is not: it was for the token before.
        if draft.approved?.token != next?.token { draft.approved = nil }
    }

    /* Another device approved `request`: taken only for the step as it stands, and the form's own button then sends it. */
    public mutating func approved(_ request: ApprovedRequest) {
        guard request.token == challenge?.token else { return }
        draft.approved = request
        error = ""
    }

    /* Something the step's own fields say that no refusal carried (the other device could not be asked at all). */
    public mutating func say(_ words: String) { error = words }

    /* Why nothing can answer: nothing this build knows was offered (update), or the ways ran out after refusals (updating would not help). */
    public var nothingLeft: String {
        challenge.map { StepOffer.methods($0, passkeys: passkeys, device: device).isEmpty } == true ? StepWords.cannotAnswer : StepWords.noWayLeft
    }

    /*
     * What the change carries: nil when no step is asked, and thrown `Unready` when what was typed
     * cannot be sent yet (the field says why). A passkey or security key is not asked here: the
     * change's own press sends what this returns (`StepSending.answer`), and the key is asked then.
     */
    public struct Unready: Error {
        public init() {}
    }
    public mutating func prove() throws -> StepSending? {
        guard let challenge else { return nil }
        tried = true
        guard let method = shown else { throw AuthError.message(nothingLeft) }
        if draft.problem(for: method) != nil { throw Unready() }
        do {
            let sending = try draft.sending(to: challenge, method: method)
            // A new press: what the last one came to (a key that was not used) is no longer said.
            if method == .webauthn { error = "" }
            return sending
        } catch let error as CoreError {
            // A mistyped phrase: the core's words, beside the field.
            self.error = ErrorWords.say(error) ?? ""
            tried = false
            throw Unready()
        }
    }

    /* What a failed change means for the step. */
    public enum Next: Sendable, Equatable {
        /* Not the step's: the form shows the error as its own. */
        case notStep
        /* The step's, and its fields say why: the same step can be answered again. */
        case again
        /* A new step is needed (none was asked yet, or this one is over): fetch one, keeping what was typed. */
        case renew
    }

    public mutating func failed(_ failure: Error) -> Next {
        if let unused = failure as? KeyUnused, challenge != nil {
            // The key's sheet was closed, or no key answered: nothing was sent, and the same step still stands.
            error = unused.message
            tried = false
            return .again
        }
        // Anything that is not the step's own refusal (no reply, a lost one, the address's own 429) leaves the step
        // as it was, another device's approval included: the form's button sends the same change again.
        guard case StepError.refused(let refusal, let message) = failure else { return .notStep }
        // The method on screen is the one the refused change carried.
        let carried = shown
        switch refusal {
        case .required:
            // Asked for the first time: the fields appear, and say nothing yet.
            error = challenge == nil ? "" : message
            return .renew
        case .expired:
            error = message
            return .renew
        case .wrong:
            error = message
            tried = false
            refusals += 1
            // A wrong code is of no more use, and the next one is typed from the first cell.
            if carried == .totp { draft.totp = "" }
            // An approval the step refused is not offered to it again: the other device is asked afresh, or another way used.
            if carried == .device { draft.approved = nil }
            return .again
        case .frozen, .limited, .unavailable, .deviceUnavailable, .deviceBusy, .deviceLimited:
            error = message
            tried = false
            methods = StepOutcome.left(methods, after: refusal, tried: carried)
            if carried == .device { draft.approved = nil }
            return .again
        case .pending:
            // The approval had not landed where the change went: nothing was counted and nothing is said. The wait goes on.
            error = ""
            tried = false
            draft.approved = nil
            return .again
        case .deviceChoice, .deviceMismatch, .deviceCode, .approvalOver, .approvalTaken, .approvalRefused:
            // The request to the other device ended, or was not made; the step itself still stands, and can be asked again.
            error = message
            tried = false
            draft.approved = nil
            return .again
        // `last-method`: nothing was removed and the answer was not used up, so it stays for the press that agrees.
        case .setupRequired, .updateRequired, .lastMethod, .busy, .other:
            return .notStep
        }
    }
}
