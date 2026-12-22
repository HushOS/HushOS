import Foundation
import Observation

/*
 * Sign-up's steps, apart from how they look (SignupView): the email, the six digits it brings (or its link), then
 * the name and password. The rules are the web's (apps/web/src/lib/auth/code-flow.ts), and Android's twin is
 * ui/account/SignupFlow.kt.
 *
 * One request at a time, and an answer counts only for the visit that asked: the person may have gone on to another
 * address, or away. A link that arrives meanwhile waits for the request under way: the code being checked may be the
 * one that ends it. The code's handle is held here only, in memory; with the app stopped, the emailed link still
 * finishes the sign-up.
 */
@MainActor @Observable
public final class SignupFlow {
    public enum Step: Equatable { case email, code, inbox, openingLink, linkFailed(String), details(SignupEnrollment), created }
    public enum Doing: Equatable { case sending, checking, openingLink }

    public struct Requests: Sendable {
        var send: @Sendable (_ origin: String, _ email: String) async throws -> String?
        var check: @Sendable (_ origin: String, _ email: String, _ handle: String, _ code: String) async throws -> SignupEnrollment
        var open: @Sendable (_ origin: String, _ token: String) async throws -> SignupEnrollment
        /* The moment a right code is shown as right, before the next page. */
        var settle: @Sendable () async -> Void

        public static let real = Requests(
            send: { try await Auth.requestSignupEmail(origin: $0, email: $1) },
            check: { try await Auth.verifySignupCode(origin: $0, email: $1, handle: $2, code: $3) },
            open: { try await Auth.verifySignupLink(origin: $0, token: $1) },
            settle: { try? await Task.sleep(for: .milliseconds(350)) }
        )
    }

    private struct Sent { let origin: String, address: String; var handle: String? }

    public static let digits = 6

    public private(set) var step = Step.email
    public private(set) var doing: Doing?
    public private(set) var code = ""
    /* Said under the code; `refusals` counts them, so the same words twice are still two refusals. */
    public private(set) var wrong = ""
    public private(set) var refusals = 0
    /* The request failed on the way: what was typed stays. */
    public private(set) var failed = ""
    public private(set) var resent = false
    public private(set) var right = false
    /* Said over the inbox page when it took the code page's place, and over the name and password. */
    public private(set) var note = ""
    /* Which name and password are being typed: another one once another address is confirmed, so a password meant for one address never makes the account of another. */
    public private(set) var form = 0
    private var confirmed: String?
    /* The account is being made: no link replaces what it was made from. */
    public var creating = false

    /* The address the email went to. */
    public var address: String { sent?.address ?? "" }

    private var sent: Sent?
    private var visit = 0
    /* The link last opened: opened again, its token is spent, so what it started stands. Unless it failed. */
    private var lastLink: (token: String, failed: Bool)?
    private var waitingLink: (origin: String, token: String)?
    private let requests: Requests
    private let onSent: (String) -> Void

    /* `onSent` hears the server an email came from, also when the person has left the page by then. */
    public init(requests: Requests = .real, onSent: @escaping (_ origin: String) -> Void = { _ in }) {
        self.requests = requests
        self.onSent = onSent
    }

    // MARK: The email

    public func send(to email: String, origin: String) async {
        await ask(Sent(origin: origin, address: email, handle: nil), again: false)
    }

    public func sendAgain() async {
        guard let sent else { return }
        await ask(sent, again: true)
    }

    private func ask(_ to: Sent, again: Bool) async {
        guard doing == nil else { return }
        let mine = visit
        doing = .sending
        // The old code's digits go now, so that what the field holds later was typed for the new one.
        code = ""
        (right, wrong, failed, resent) = (false, "", "", false)
        do {
            let handle = try await requests.send(to.origin, to.address)
            onSent(to.origin)
            if mine == visit {
                doing = nil
                sent = Sent(origin: to.origin, address: to.address, handle: handle)
                (resent, note) = (again, "")
                step = handle == nil ? .inbox : .code
                // Typed while this was on its way: it goes by itself, as it would have then.
                if handle != nil, code.count == Self.digits { await check() }
            }
        } catch {
            if mine == visit { (doing, failed) = (nil, Self.words(error)) }
        }
        await openWaitingLink()
    }

    // MARK: The code

    /* What the field holds now: its digits, however they were typed or pasted. True when they are to be sent (`check`): the sixth sends itself. */
    public func type(_ text: String) -> Bool {
        guard doing != .checking else { return false }
        let digits = String(text.filter { $0.isASCII && $0.isNumber }.prefix(Self.digits))
        guard digits != code else { return false }
        (code, wrong) = (digits, "")
        return digits.count == Self.digits && doing == nil
    }

    public func check() async {
        guard doing == nil, let sent, let handle = sent.handle else { return }
        guard code.count == Self.digits else { wrong = "Enter the six digits from the email."; return }
        let mine = visit
        doing = .checking
        (wrong, failed) = ("", "")
        do {
            let enrollment = try await requests.check(sent.origin, sent.address, handle, code)
            if mine == visit {
                right = true
                await requests.settle()
            }
            if mine == visit { verified(enrollment) }
        } catch let refusal as SignupCodeRefusal {
            if mine == visit {
                (doing, code) = (nil, "")
                switch refusal {
                case .again(let why):
                    wrong = why
                    refusals += 1
                case .linkOnly(let why):
                    self.sent?.handle = nil
                    (note, resent, step) = (why, false, .inbox)
                }
            }
        } catch {
            if mine == visit { (doing, failed) = (nil, Self.words(error)) }
        }
        await openWaitingLink()
    }

    /* The address is confirmed: the handle is gone. The address and the digits stay for the page sliding away. */
    private func verified(_ enrollment: SignupEnrollment) {
        sent?.handle = nil
        (doing, wrong, failed, resent, note) = (nil, "", "", false, "")
        if enrollment.email != confirmed { (confirmed, form) = (enrollment.email, form + 1) }
        step = .details(enrollment)
    }

    // MARK: The link

    public func openLink(_ token: String, origin: String) async {
        if let lastLink, lastLink.token == token, !lastLink.failed { return }
        guard doing == nil else { waitingLink = (origin, token); return }
        let (mine, before) = (visit, step)
        lastLink = (token, false)
        doing = .openingLink
        // Past the address already: looked at without taking the page away.
        let quietly: Bool
        switch before {
        case .details, .created: quietly = true
        default: quietly = false; step = .openingLink
        }
        let answer: Result<SignupEnrollment, Error>
        do { answer = .success(try await requests.open(origin, token)) } catch { answer = .failure(error) }
        guard mine == visit else { await openWaitingLink(); return }
        doing = nil
        switch answer {
        case .success(let enrollment):
            if !creating { verified(enrollment) }
        case .failure(let error):
            lastLink = (token, true)
            if quietly {
                if case .details = step { note = "Your email is already confirmed." }
            } else if before == .code {
                step = .code
                failed = SignupLinkProblem(Self.words(error)).overCode
            } else {
                step = .linkFailed(Self.words(error))
            }
        }
        await openWaitingLink()
    }

    private func openWaitingLink() async {
        guard doing == nil, let link = waitingLink else { return }
        waitingLink = nil
        await openLink(link.token, origin: link.origin)
    }

    // MARK: Elsewhere

    /* Another address, or away: whatever is still on its way is no longer for this page, and the handle is gone. */
    public func leave() {
        visit += 1
        sent = nil
        (doing, right, code, wrong, failed, resent, note) = (nil, false, "", "", "", false, "")
        step = .email
    }

    /* Sign-up itself is left. */
    public func close() {
        end()
        leave()
    }

    /*
     * Sign-up is over, whoever ended it (Cancel, the account made, a reset link in its place): a link still waiting is not
     * opened behind it, where its token would be spent unseen. The page stays as it is while it slides away.
     */
    public func end() {
        visit += 1
        (doing, waitingLink) = (nil, nil)
        sent?.handle = nil
    }

    /* The account exists, but the sign-in after it didn't happen. */
    public func created() { step = .created }

    private static func words(_ error: Error) -> String {
        ErrorWords.say(error, otherwise: "Please try again.") ?? "Please try again."
    }
}

/* What a refused code asks of the page; anything else is a request that did not get through. */
public enum SignupCodeRefusal: Error, Equatable {
    /* Wrong, or over: another one can be typed. */
    case again(String)
    /* Only the link will do from here, and why. */
    case linkOnly(String)

    init?(status: Int, body: [String: Any]) {
        let said = body["message"] as? String ?? "Something went wrong. Try again in a moment."
        switch body["code"] as? String {
        case "code-wrong", "code-over": self = .again(said)
        case "code-limited", "code-unavailable": self = .linkOnly(said)
        // A server from before codes has no such route.
        default:
            guard status == 404 else { return nil }
            self = .linkOnly("Codes don’t work right now. Open the link in the email instead.")
        }
    }
}

/* Why a sign-up link can't be used, read from the server's words as the web reads them (routes/register/complete). */
public enum SignupLinkProblem: Equatable {
    case otherFlow, expired, other(String)

    public init(_ why: String) {
        if why.contains("different account flow") { self = .otherFlow }
        else if why.range(of: "expired|invalid|used|not valid|no longer", options: [.regularExpression, .caseInsensitive]) != nil { self = .expired }
        else { self = .other(why) }
    }

    public var title: String {
        switch self {
        case .otherFlow: "This link is for something else"
        case .expired: "This link has expired"
        case .other: "This link didn’t work"
        }
    }

    public var detail: String {
        switch self {
        case .otherFlow: "It resets a password. Open the newest email, or send a new one."
        case .expired: "Links work once, for 30 minutes."
        case .other(let why): why
        }
    }

    /* Over a code that still waits to be typed. */
    var overCode: String {
        if case .other(let why) = self { return why }
        return "\(title). Type the code from the email."
    }
}
